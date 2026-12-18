import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { call_rpc, type RpcConnection } from '@zmkfirmware/zmk-studio-ts-client';
import { subscribeNotifications } from './notificationHub';
import {
  decodeCustomSettingsNotification,
  decodeCustomSettingsResponse,
  type CustomSettingRecord,
} from './customSettingsSafeProtocol';
import {
  encodeListSettingsAllRequest,
  encodeWriteSettingSplitRequest,
} from './customSettingsSplitProtocol';
import {
  imageHalf,
  imageOf,
  readKeyboard,
  requestBootloader,
  sideName,
  sourceFolder,
  type FwSettings,
  type KeyboardFw,
  type ReadyFirmware,
  type Side,
} from './fwupdater/web-firmware-updater';
import { Updater, type UpdatePlan } from './fwupdater/updater';

// Firmware update panel for zmk-feature-web-firmware-updater.
// The update engine is src/fwupdater/ (copied from that module's web/src/core, MIT).
// This file only adapts its FwSettings interface to MyKeebStudio's custom-settings
// client and renders the Updater steps.

type Props = {
  connection: RpcConnection;
  customSettingsSubsystemIndex: number;
  moduleSubsystemIndex: number;
  nickeyBootSubsystemIndex: number | null;
  onDebug: (message: string, detail?: unknown) => void;
  /** False once the half has rebooted into its bootloader (expected mid-update). */
  connected?: boolean;
  /** Lets the shell keep this panel mounted across that disconnect.
   *  `closed` distinguishes the user dismissing the panel from the plan
   *  merely finishing (done), after which the shell should drop the
   *  "FW updating" state but keep the completion message visible. */
  onPlanActiveChange?: (active: boolean, closed?: boolean) => void;
};

const LIST_QUIET_MS = 600;
const LIST_MAX_WAIT_MS = 8000;

function makeSettings(props: Props): FwSettings {
  const { connection, customSettingsSubsystemIndex, moduleSubsystemIndex, nickeyBootSubsystemIndex, onDebug } = props;
  async function call(payload: Uint8Array, label: string) {
    onDebug(`RPC -> fw updater ${label}`, { bytes: payload.length });
    const response = await call_rpc(connection, {
      custom: { call: { subsystemIndex: customSettingsSubsystemIndex, payload } },
    });
    const responsePayload = response.custom?.call?.payload;
    if (!responsePayload) throw new Error(`FW updater ${label} returned no payload.`);
    const status = decodeCustomSettingsResponse(responsePayload);
    onDebug(`RPC <- fw updater ${label}`, status);
    return status;
  }
  return {
    async list(key) {
      const found: { key: string; source: number; text: string }[] = [];
      let finish: () => void = () => {};
      const done = new Promise<void>((resolve) => (finish = resolve));
      let quiet: ReturnType<typeof setTimeout> | undefined;
      let max: ReturnType<typeof setTimeout> | undefined;
      let responded = false;
      const restart = () => {
        if (!responded) return;
        clearTimeout(quiet);
        quiet = setTimeout(finish, LIST_QUIET_MS);
      };
      const off = subscribeNotifications(connection, (notification) => {
        const custom = notification.custom?.customNotification;
        if (!custom || custom.subsystemIndex !== customSettingsSubsystemIndex) return;
        try {
          const decoded = decodeCustomSettingsNotification(custom.payload);
          const item = decoded?.setting;
          if (!item || item.customSubsystemIndex !== moduleSubsystemIndex) return;
          if (key !== undefined && item.key !== key) return;
          found.push({
            key: item.key,
            source: item.source,
            text: item.value?.type === 'string' ? item.value.value : '',
          });
          restart();
        } catch {
          // Other tools' notifications share this channel; ignore undecodable ones.
        }
      });
      try {
        await call(encodeListSettingsAllRequest(false), 'list_settings(all)');
        responded = true;
        max = setTimeout(finish, LIST_MAX_WAIT_MS);
        restart();
        await done;
      } finally {
        off();
        clearTimeout(quiet);
        clearTimeout(max);
      }
      return found;
    },
    async write(key, source, value) {
      // Nickey44/XELBO diagnostic path: when the firmware advertises the
      // nickey_boot subsystem, reboot through it directly (bootmode
      // retention, the &bootloader path) instead of the updater's
      // bootloader_request setting write, which produced no response
      // and no bootloader port on this hardware. The status reply also
      // reports how often the setting's changed event fired, which
      // separates a broken write path from a bootloader that ignores
      // the magic. Wipe (value 2) maps to nickey_boot op 4 (erase the
      // storage partition, then the same bootmode reboot); leaving it
      // on the setting write meant the bootloader never started.
      if (key === 'bootloader_request' && source === 0 && (value === 1 || value === 2) && nickeyBootSubsystemIndex !== null) {
        const bootCall = async (op: number) => {
          onDebug(`RPC -> nickey_boot op=${op}`);
          const response = await call_rpc(connection, {
            custom: { call: { subsystemIndex: nickeyBootSubsystemIndex, payload: new Uint8Array([op]) } },
          });
          const payload = response.custom?.call?.payload;
          if (!payload || payload.length < 8) throw new Error('nickey_boot returned no status payload.');
          const status = {
            op: payload[0],
            diagReqCount: payload[1],
            diagLastKind: payload[2] === 255 ? -1 : payload[2],
            diagLastValue: payload[3] === 255 ? -1 : payload[3],
            uptimeS: payload[4] | (payload[5] << 8) | (payload[6] << 16) | (payload[7] << 24),
          };
          onDebug(`RPC <- nickey_boot op=${op}`, status);
          // Firmware without the requested op clamps it to status (0);
          // treat that as failure so we fall back instead of waiting
          // for a reboot that will never happen.
          if (status.op !== op) throw new Error(`nickey_boot op ${op} not supported (replied ${status.op}).`);
          return status;
        };
        try {
          await bootCall(0);
          await bootCall(value === 2 ? 4 : 1);
          onDebug('nickey_boot: bootmode reboot requested, response received');
          return;
        } catch (cause) {
          onDebug('nickey_boot path failed, falling back to bootloader_request write', String(cause));
        }
      }
      // Mode 0 (memory/staged): the bootloader request must never stay in flash.
      const record = {
        customSubsystemIndex: moduleSubsystemIndex,
        key,
        source,
        value: null,
      } as unknown as CustomSettingRecord;
      const pending = call(
        encodeWriteSettingSplitRequest(record, { type: 'int32', value }),
        `write_setting(${key}, source=${source})`,
      );
      if (key !== 'bootloader_request') {
        await pending;
        return;
      }
      // The half reboots into its bootloader ~300 ms after this write, so the
      // RPC response may never arrive and this transport does not reject the
      // pending call on disconnect. Do not wait forever: after a grace period
      // treat it as sent and let the updater look for the bootloader port
      // (it errors out there if the half never actually rebooted).
      pending.catch(() => {});
      const answered = await Promise.race([
        pending.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 4000)),
      ]);
      if (!answered) onDebug('bootloader_request: no RPC response within 4s, assuming reboot');
      else await pending;
    },
  };
}

export default function FwUpdater(props: Props) {
  const settings = useMemo(() => makeSettings(props), [
    props.connection,
    props.customSettingsSubsystemIndex,
    props.moduleSubsystemIndex,
    props.nickeyBootSubsystemIndex,
  ]);
  const [keyboard, setKeyboard] = useState<KeyboardFw | null>(null);
  const [error, setError] = useState('');
  const [wipe, setWipe] = useState(false);
  const [plan, setPlan] = useState<UpdatePlan | null>(null);
  const [, setTick] = useState(0);
  const updaterRef = useRef<Updater | null>(null);

  const load = useCallback(async () => {
    setError('');
    try {
      setKeyboard(await readKeyboard(settings));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [settings]);

  useEffect(() => {
    void load();
  }, [load]);

  const centralSide: Side | null = keyboard?.central?.side ?? null;
  const folder = keyboard ? sourceFolder(keyboard.source) : null;

  function startPlan(files?: Partial<Record<Side, ReadyFirmware>>) {
    if (!centralSide || !keyboard) return;
    const next: UpdatePlan = {
      central: centralSide,
      folder: files ? null : folder,
      files,
      wipe,
      product: keyboard.product || undefined,
      rebootCentral: (wipeSettings) => requestBootloader(settings, 0, wipeSettings),
    };
    const updater = new Updater(next, () => setTick((n) => n + 1));
    updaterRef.current = updater;
    setPlan(next);
    // The half disconnects when it reboots into its bootloader; the shell
    // must keep this panel (and the running Updater) alive across that.
    props.onPlanActiveChange?.(true);
    void updater.start();
  }

  async function pickFiles(fileList: FileList | null) {
    if (!fileList?.length) return;
    setError('');
    try {
      const files: Partial<Record<Side, ReadyFirmware>> = {};
      for (const file of Array.from(fileList)) {
        const image = imageOf(new Uint8Array(await file.arrayBuffer()));
        const half = imageHalf(image);
        if (!half) throw new Error(`${file.name}: 左右を判別できません（モジュール入りの FW が必要です）`);
        files[half.side] = { tag: half.version, side: half.side, name: file.name, image };
      }
      // One half only is fine, but the connected (central) half must be in
      // the selection: the update always starts by rebooting it.
      if (centralSide && !files[centralSide])
        throw new Error(
          `${sideName(centralSide)}用の FW ファイルも選んでください（書き込みは接続中の手から始まります）`,
        );
      startPlan(files);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const updater = updaterRef.current;
  const step = updater?.step;

  // Writing finished: tell the shell the update is no longer active so the
  // header leaves the "FW 更新中…" state and Connect USB becomes usable
  // again, without waiting for the user to press 閉じる. The panel itself
  // stays mounted (shell latches it) so this completion message remains.
  const onPlanActiveChangeRef = useRef(props.onPlanActiveChange);
  onPlanActiveChangeRef.current = props.onPlanActiveChange;
  const planDone = step?.at === 'done';
  useEffect(() => {
    if (planDone) onPlanActiveChangeRef.current?.(false);
  }, [planDone]);

  return (
    <div className="panel">
      <h3>ファームウェア更新</h3>
      <p>ブラウザから FW を書き換えます（Chrome / Edge、USB 接続）。設定は残ります。</p>
      {error && <p className="error">{error}</p>}
      {!keyboard && !error && <p>キーボードの情報を読んでいます…</p>}
      {keyboard && (
        <>
          <ul>
            {keyboard.halves.map((half) => (
              <li key={`${half.side}-${half.source}`}>
                {sideName(half.side)}: {half.version}
                {half.source === 0 ? '（接続中）' : ''}
              </li>
            ))}
          </ul>
          {keyboard.halves.length === 0 && <p>左右の情報を取得できませんでした。</p>}
          <label>
            <input type="checkbox" checked={wipe} onChange={(e) => setWipe(e.target.checked)} />
            設定をすべて消して入れ直す
          </label>
          {!plan && (
            <div>
              <button disabled={!folder || !centralSide} onClick={() => startPlan()}>
                最新にする
              </button>
              {!folder && <span> 公開先が未設定のため「最新にする」は使えません。</span>}
              <label>
                FW ファイル（.uf2、左右まとめて可・片手だけでも可）
                <input type="file" accept=".uf2" multiple onChange={(e) => void pickFiles(e.target.files)} />
              </label>
              <button onClick={() => void load()}>再読み込み</button>
            </div>
          )}
        </>
      )}
      {plan && updater && step && (
        <div>
          {step.at === 'prepare' && <p>準備しています…</p>}
          {step.at === 'reboot' && <p>{sideName(step.side)}を書き込みモードに切り替えています…</p>}
          {step.at === 'pick' && (
            <>
              <p>一覧から新しく出た項目を選んでください（XELBO では「XELBO - nRF Serial」と出ます。通常起動時の名前の項目は選ばないでください）。UF2 ドライブが出ている場合は、選んだ .uf2 をそのドライブへコピーしても書き込めます。</p>
              <button onClick={() => void updater.pick()}>選ぶ</button>
            </>
          )}
          {step.at === 'write' && (
            <p>
              {sideName(step.side)}に書き込んでいます…
              {step.progress ? ` ${Math.round((step.progress.sent / Math.max(1, step.progress.total)) * 100)}%` : ''}
            </p>
          )}
          {step.at === 'plug' && (
            <>
              <p>ケーブルを外して、{sideName(step.side)}を USB でつないでください。</p>
              <button onClick={() => void updater.peripheralPlugged()}>つないだ</button>
            </>
          )}
          {step.at === 'done' && <p>完了しました。右上の Connect USB から再接続してください。</p>}
          {updater.error && (
            <>
              <p className="error">{updater.error}</p>
              <button onClick={() => void updater.retry()}>もう一度</button>
            </>
          )}
          <button
            onClick={() => {
              updaterRef.current = null;
              setPlan(null);
              props.onPlanActiveChange?.(false, true);
              // After a bootloader reboot there is no Studio connection to
              // reload from; the user reconnects with Connect USB.
              if (props.connected !== false) void load();
            }}
          >
            閉じる
          </button>
        </div>
      )}
    </div>
  );
}
