import { useEffect, useState } from 'react';
import { call_rpc, type RpcConnection } from '@zmkfirmware/zmk-studio-ts-client';
import {
  decodeDongleCommandResponse,
  decodeDongleSlotsResponse,
  encodeDongleDeleteSlotRequest,
  encodeDongleGetSlotsRequest,
  encodeDongleOpenPairingWindowRequest,
  encodeDongleSetActiveRequest,
  type DongleSettingsState,
} from './dongleSettingsProtocol';
import { useLanguage } from './i18n';
import './dongleSettings.css';

type Props = {
  connection: RpcConnection;
  subsystemIndex: number;
  onDebug?: (event: string, detail?: unknown) => void;
};

type Command = 'set-active' | 'delete' | 'open-pairing';

export default function DongleSettings({ connection, subsystemIndex, onDebug }: Props) {
  const { isJapanese } = useLanguage();
  const [state, setState] = useState<DongleSettingsState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function call(payload: Uint8Array, label: string) {
    onDebug?.(`Dongle RPC -> ${label}`, { subsystemIndex, bytes: Array.from(payload) });
    const response = await call_rpc(connection, { custom: { call: { subsystemIndex, payload } } });
    const bytes = response.custom?.call?.payload;
    if (!bytes) throw new Error('Dongle settings returned no payload');
    onDebug?.(`Dongle RPC <- ${label}`, { bytes: Array.from(bytes) });
    return bytes;
  }

  async function refresh() {
    setBusy(true);
    setError(null);
    try {
      const bytes = await call(encodeDongleGetSlotsRequest(), 'get_slots');
      setState(decodeDongleSlotsResponse(bytes));
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void refresh();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, subsystemIndex]);

  async function runCommand(command: Command, index?: number) {
    setBusy(true);
    setError(null);
    try {
      let payload: Uint8Array;
      let label: string;
      switch (command) {
        case 'set-active':
          payload = encodeDongleSetActiveRequest(index ?? 0);
          label = `set_active(${index})`;
          break;
        case 'delete':
          payload = encodeDongleDeleteSlotRequest(index ?? 0);
          label = `delete_slot(${index})`;
          break;
        case 'open-pairing':
          payload = encodeDongleOpenPairingWindowRequest();
          label = 'open_pairing_window';
          break;
      }

      const bytes = await call(payload, label);
      const result = decodeDongleCommandResponse(bytes);
      setState(result.state);
      if (result.status !== 0) throw new Error(`${label} failed: ${result.status}`);
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      setBusy(false);
    }
  }

  const slots = state?.slots ?? [];
  const usedCount = slots.filter((slot) => slot.used).length;
  const activeSlot = slots.find((slot) => slot.index === state?.activeSlot);

  return (
    <div className="dongle-settings compact">
      <section className="panel dongle-overview compact">
        <div>
          <div className="eyebrow">ESB-HID receiver</div>
          <h3>{isJapanese ? 'ドングル設定' : 'Dongle Settings'}</h3>
          <p>{isJapanese ? 'ESBドングルに登録されたキーボードのスロットを管理します。' : 'Manage the keyboard slots registered on the ESB dongle.'}</p>
        </div>
        <button className="button secondary" type="button" onClick={() => void refresh()} disabled={busy}>
          {busy ? (isJapanese ? '更新中…' : 'Refreshing…') : (isJapanese ? '更新' : 'Refresh')}
        </button>
      </section>

      {error && <div className="notice">{error}</div>}

      {!state ? (
        <section className="panel empty"><div>{busy ? (isJapanese ? 'スロット情報を取得中…' : 'Reading slot state…') : (isJapanese ? 'スロット情報を取得できませんでした。' : 'Slot state unavailable.')}</div></section>
      ) : (
        <section className="panel dongle-slot-list">
          <div className="dongle-slot-list-head" aria-hidden="true">
            <span>{isJapanese ? 'スロット' : 'Slot'}</span>
            <span>{isJapanese ? 'キーボード' : 'Keyboard'}</span>
            <span>{isJapanese ? '接続' : 'Connection'}</span>
            <span>{isJapanese ? '操作' : 'Actions'}</span>
          </div>

          {slots.map((slot) => {
            const active = state.activeSlot === slot.index;
            return (
              <article className={`dongle-slot-row ${active ? 'active' : ''}`} key={slot.index}>
                <div className="dongle-slot-id">
                  <strong>#{slot.index}</strong>
                  {active && <span className="dongle-badge active">{isJapanese ? '選択中' : 'Active'}</span>}
                </div>

                <div className="dongle-slot-name">
                  {slot.used ? (
                    <>
                      <span className="dongle-slot-keyboard-name">{slot.name || (isJapanese ? '（名前なし）' : '(unnamed)')}</span>
                      <span className="dongle-badge registered">{isJapanese ? '登録済み' : 'Registered'}</span>
                    </>
                  ) : (
                    <span className="dongle-badge empty-slot">{isJapanese ? '空き' : 'Empty'}</span>
                  )}
                </div>

                <div className="dongle-slot-connection">
                  {slot.used ? (
                    <span className={`dongle-badge ${slot.connected ? 'connected' : 'disconnected'}`}>
                      {slot.connected ? (isJapanese ? '接続中' : 'Connected') : (isJapanese ? '未接続' : 'Disconnected')}
                    </span>
                  ) : (
                    <span className="dongle-empty-connection" aria-label={isJapanese ? '未登録' : 'Not registered'}>—</span>
                  )}
                </div>

                <div className="dongle-slot-actions compact">
                  <button className="button small" type="button" disabled={busy || active || !slot.used} onClick={() => void runCommand('set-active', slot.index)}>
                    {isJapanese ? '選択' : 'Select'}
                  </button>
                  {slot.used && (
                    <button
                      className="button danger small"
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        const label = slot.name || `#${slot.index}`;
                        const ok = window.confirm(isJapanese
                          ? `スロット #${slot.index}（${label}）の登録を削除しますか？\n再ペアリングが必要になります。`
                          : `Delete the registration in slot #${slot.index} (${label})?\nPairing will be required again.`);
                        if (ok) void runCommand('delete', slot.index);
                      }}
                    >
                      {isJapanese ? '削除' : 'Delete'}
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </section>
      )}

      <section className="dongle-footer-actions">
        <span className="dongle-footer-note">
          {state
            ? (isJapanese
              ? `${slots.length} スロット · 登録 ${usedCount} 台 · 現在 ${activeSlot?.used ? (activeSlot.name || `#${activeSlot.index}`) : 'なし'}`
              : `${slots.length} slots · ${usedCount} registered · active ${activeSlot?.used ? (activeSlot.name || `#${activeSlot.index}`) : 'none'}`)
            : ''}
        </span>
        {state?.pairingWindowOpen ? (
          <span className="dongle-pairing-open">
            {isJapanese ? 'ペアリング窓が開いています。キーボード側でペアリング操作をしてください。' : 'Pairing window is open. Start pairing on the keyboard.'}
          </span>
        ) : (
          <button className="button small" type="button" disabled={busy || !state} onClick={() => void runCommand('open-pairing')}>
            {isJapanese ? 'ペアリング窓を開く' : 'Open pairing window'}
          </button>
        )}
      </section>
    </div>
  );
}
