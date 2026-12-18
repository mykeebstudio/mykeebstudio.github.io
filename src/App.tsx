import { useEffect, useMemo, useRef, useState } from 'react';
import {
  call_rpc,
  create_rpc_connection,
  type RpcConnection,
} from '@zmkfirmware/zmk-studio-ts-client';
import type { KeyPhysicalAttrs } from '@zmkfirmware/zmk-studio-ts-client/keymap';
import {
  connectSerial,
  type ClosableRpcTransport,
} from './serialTransport';
import LayerViewer from './LayerViewer';
import KeymapBackup from './KeymapBackup';
import ComboEditor from './ComboEditor';
import CustomSettings from './CustomSettings';
import RuntimeInputProcessor from './RuntimeInputProcessor';
import Lighting from './Lighting';
import ZmkBatteryHistory from './ZmkBatteryHistory';
import FwUpdater from './FwUpdater';
import {
  decodeGetComboResponse,
  decodeGlobalSettingsResponse,
  decodeRuntimeComboResponse,
  decodeStatusResponse,
  encodeGetComboRequest,
  encodeGetGlobalSettingsRequest,
  encodeListCombosRequest,
  encodeSaveRequest,
  encodeSetComboNameRequest,
  encodeSetComboRequest,
  type RuntimeComboGlobalSettings,
  type RuntimeComboRecord,
} from './runtimeComboProtocol';
import { useBehaviorOptions } from './useStudioCore';
import { setConnectedDeviceName } from './deviceIdentity';
import {
  clearKeyTesterStudioSnapshot,
  setKeyTesterStudioSnapshot,
} from './keyTesterStudioSnapshot';

const RUNTIME_COMBO_SUBSYSTEM_ID = 'cormoran__runtime_combo';
const CUSTOM_SETTINGS_SUBSYSTEM_ID = 'cormoran_custom_settings';
const RUNTIME_INPUT_SUBSYSTEM_ID = 'cormoran_rip';
const CORNE_LIGHTING_SUBSYSTEM_ID = 'corne_lighting';
const BATTERY_HISTORY_SUBSYSTEM_ID = 'zmk__battery_history';
const WEB_FW_UPDATER_SUBSYSTEM_ID = 'simplelab__web_fw_updater';
const NICKEY_BOOT_SUBSYSTEM_ID = 'nickey_boot';

type CustomSubsystem = { index: number; identifier: string };
type ActiveTool = 'runtime-combo' | 'layer-viewer' | 'keymap-backup' | 'custom-settings' | 'trackball' | 'lighting' | 'battery-history' | 'fw-update';

const sourceLabel = (source: number) => {
  if (source === 1) return 'Default';
  if (source === 2) return 'Overridden';
  if (source === 3) return 'Runtime';
  return 'Empty';
};

const hex = (bytes: Uint8Array) =>
  Array.from(bytes).map((value) => value.toString(16).padStart(2, '0')).join(' ');

export default function App() {
  const [transport, setTransport] = useState<ClosableRpcTransport | null>(null);
  const [connection, setConnection] = useState<RpcConnection | null>(null);
  const [subsystems, setSubsystems] = useState<CustomSubsystem[]>([]);
  const [combos, setCombos] = useState<RuntimeComboRecord[]>([]);
  const [comboSettings, setComboSettings] = useState<RuntimeComboGlobalSettings | null>(null);
  const [comboError, setComboError] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [draft, setDraft] = useState<RuntimeComboRecord | null>(null);
  const [physicalKeys, setPhysicalKeys] = useState<KeyPhysicalAttrs[] | null>(null);
  const [layerNames, setLayerNames] = useState<string[]>([]);
  const [deviceName, setDeviceName] = useState('');
  const [busy, setBusy] = useState(false);
  const [studioLocked, setStudioLocked] = useState(false);
  const [message, setMessage] = useState('Chrome / Edge Web Serial ready');
  const [activeTool, setActiveTool] = useState<ActiveTool>('runtime-combo');
  const [menuOpen, setMenuOpen] = useState(() => localStorage.getItem('my-zmk-studio-menu-open') !== 'false');
  const rpcAbortRef = useRef<AbortController | null>(null);
  const unlockPollBusyRef = useRef(false);
  // FW Update: the half disconnects when it reboots into its bootloader.
  // Keep the panel (and its running Updater) mounted across that expected
  // disconnect instead of dropping to the "not connected" screen, which
  // used to cancel the port pick / DFU flow. The snapshot holds the last
  // live connection + subsystem indices so the panel props stay stable.
  const [fwUpdateActive, setFwUpdateActive] = useState(false);
  const fwUpdateActiveRef = useRef(false);
  // Latched once a plan starts so the panel (and its completion message)
  // survives both the bootloader disconnect and the plan finishing;
  // cleared only when the user closes the panel. fwUpdateActive alone
  // drives the header "FW 更新中…" state, so it can drop at done.
  const [fwPanelLatched, setFwPanelLatched] = useState(false);
  const [fwPanelProps, setFwPanelProps] = useState<{
    connection: RpcConnection;
    customSettingsSubsystemIndex: number;
    moduleSubsystemIndex: number;
    nickeyBootSubsystemIndex: number | null;
  } | null>(null);

  const behaviorOptions = useBehaviorOptions(studioLocked ? null : connection);
  const serialSupported = typeof navigator !== 'undefined' && 'serial' in navigator;
  const connected = !!transport && !!connection;
  const runtimeCombo = useMemo(
    () => subsystems.find((subsystem) => subsystem.identifier === RUNTIME_COMBO_SUBSYSTEM_ID),
    [subsystems],
  );
  const customSettings = useMemo(
    () => subsystems.find((subsystem) => subsystem.identifier === CUSTOM_SETTINGS_SUBSYSTEM_ID),
    [subsystems],
  );
  const runtimeInput = useMemo(
    () => subsystems.find((subsystem) => subsystem.identifier === RUNTIME_INPUT_SUBSYSTEM_ID),
    [subsystems],
  );
  const lighting = useMemo(
    () => subsystems.find((subsystem) => subsystem.identifier === CORNE_LIGHTING_SUBSYSTEM_ID),
    [subsystems],
  );
  const batteryHistory = useMemo(
    () => subsystems.find((subsystem) => subsystem.identifier === BATTERY_HISTORY_SUBSYSTEM_ID),
    [subsystems],
  );
  const webFwUpdater = useMemo(
    () => subsystems.find((subsystem) => subsystem.identifier === WEB_FW_UPDATER_SUBSYSTEM_ID),
    [subsystems],
  );
  const nickeyBoot = useMemo(
    () => subsystems.find((subsystem) => subsystem.identifier === NICKEY_BOOT_SUBSYSTEM_ID),
    [subsystems],
  );
  useEffect(() => {
    if (connection && customSettings && webFwUpdater) {
      setFwPanelProps({
        connection,
        customSettingsSubsystemIndex: customSettings.index,
        moduleSubsystemIndex: webFwUpdater.index,
        nickeyBootSubsystemIndex: nickeyBoot?.index ?? null,
      });
    }
  }, [connection, customSettings, webFwUpdater, nickeyBoot]);
  const fwPanelVisible = activeTool === 'fw-update' && !!fwPanelProps && (connected || fwUpdateActive || fwPanelLatched);
  const maxCombos = comboSettings?.maxCombo || 16;
  const nextFreeComboIndex = useMemo(() => {
    const used = new Set(combos.map((combo) => combo.index));
    for (let index = 0; index < maxCombos; index += 1) {
      if (!used.has(index)) return index;
    }
    return null;
  }, [combos, maxCombos]);

  useEffect(() => {
    localStorage.setItem('my-zmk-studio-menu-open', String(menuOpen));
  }, [menuOpen]);

  useEffect(() => {
    if (!connection) {
      setPhysicalKeys(null);
      clearKeyTesterStudioSnapshot();
    }
  }, [connection]);

  useEffect(() => {
    if (!studioLocked || !connection) return undefined;

    let cancelled = false;
    const timer = window.setInterval(() => {
      if (cancelled || unlockPollBusyRef.current) return;
      unlockPollBusyRef.current = true;

      void readStudioLockState(connection)
        .then(async (lockState) => {
          if (cancelled || lockState === 0) return;
          debug('Studio lock state', 'UNLOCKED');
          debug('Continuing connection after Studio unlock...');
          await loadStudioData(connection);
        })
        .catch((error) => {
          if (!cancelled) debug('Studio unlock poll failed', error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          unlockPollBusyRef.current = false;
        });
    }, 800);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      unlockPollBusyRef.current = false;
    };
  }, [studioLocked, connection]);

  function debug(event: string, detail?: unknown) {
    const timestamp = new Date().toISOString().slice(11, 23);
    const suffix = detail === undefined ? '' : ` ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    console.info(`[MyKeebStudio] ${timestamp} ${event}${suffix}`);
  }

  async function callRuntimeCombo(
    nextConnection: RpcConnection,
    subsystemIndex: number,
    payload: Uint8Array,
    label: string,
  ) {
    const started = performance.now();
    debug(`RPC -> ${label}`, `index=${subsystemIndex} bytes=[${hex(payload)}]`);
    try {
      const response = await call_rpc(nextConnection, { custom: { call: { subsystemIndex, payload } } });
      const responsePayload = response.custom?.call?.payload;
      if (!responsePayload) throw new Error('Runtime Combo returned no payload');
      debug(`RPC <- ${label}`, `${Math.round(performance.now() - started)}ms bytes=[${hex(responsePayload)}]`);
      return responsePayload;
    } catch (error) {
      debug(`RPC !! ${label}`, `${Math.round(performance.now() - started)}ms ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  async function readPhysicalLayout(nextConnection: RpcConnection) {
    try {
      debug('RPC -> keymap.getPhysicalLayouts');
      const resp = await call_rpc(nextConnection, { keymap: { getPhysicalLayouts: true } });
      const layouts = resp?.keymap?.getPhysicalLayouts;
      if (!layouts) return null;
      const keys = layouts.layouts[layouts.activeLayoutIndex]?.keys ?? null;
      debug('Physical layout loaded', { activeLayoutIndex: layouts.activeLayoutIndex, keyCount: keys?.length ?? 0 });
      return keys;
    } catch (error) {
      debug('Physical layout failed', error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  async function readRuntimeCombos(nextConnection: RpcConnection, subsystemIndex: number) {
    const settingsPayload = await callRuntimeCombo(nextConnection, subsystemIndex, encodeGetGlobalSettingsRequest(), 'get_global_settings');
    const settings = decodeGlobalSettingsResponse(settingsPayload);
    const maxCombo = settings.maxCombo || 16;
    try {
      const payload = await callRuntimeCombo(nextConnection, subsystemIndex, encodeListCombosRequest(), 'list_combos');
      const loaded = decodeRuntimeComboResponse(payload);
      debug('list_combos decoded', { count: loaded.length, maxCombo });
      return { combos: loaded, settings, mode: 'list' as const };
    } catch (error) {
      const listError = error instanceof Error ? error.message : String(error);
      debug('list_combos fallback', listError);
      const loaded: RuntimeComboRecord[] = [];
      for (let index = 0; index < maxCombo; index += 1) {
        try {
          const comboPayload = await callRuntimeCombo(nextConnection, subsystemIndex, encodeGetComboRequest(index), `get_combo(${index})`);
          const combo = decodeGetComboResponse(comboPayload);
          if (combo) loaded.push(combo);
        } catch (comboReadError) {
          const text = comboReadError instanceof Error ? comboReadError.message : String(comboReadError);
          if (text.includes('-2') || text.includes('-22')) continue;
          throw comboReadError;
        }
      }
      debug('indexed fallback complete', { count: loaded.length, maxCombo });
      return { combos: loaded, settings, mode: 'indexed' as const, listError, maxCombo };
    }
  }

  function selectCombo(combo: RuntimeComboRecord) {
    setSelectedIndex(combo.index);
    setDraft({ ...combo, keyPositions: [...combo.keyPositions] });
    setComboError(null);
    debug('Editor selected combo', { index: combo.index, name: combo.name });
  }

  async function loadStudioData(nextConnection: RpcConnection) {
    // Stock ZMK Studio RPCs always come first. Custom RPC is an optional extension
    // and must not prevent a normal Studio-only keyboard from connecting.
    debug('RPC -> core.getDeviceInfo');
    const deviceInfoResponse = await call_rpc(nextConnection, { core: { getDeviceInfo: true } });
    const keys = await readPhysicalLayout(nextConnection);
    debug('RPC -> keymap.getKeymap');
    const keymapResponse = await call_rpc(nextConnection, { keymap: { getKeymap: true } });

    let detected: CustomSubsystem[] = [];
    try {
      debug('RPC -> custom.listCustomSubsystems');
      const subsystemResponse = await call_rpc(nextConnection, { custom: { listCustomSubsystems: {} } });
      detected = (subsystemResponse.custom?.listCustomSubsystems?.subsystems ?? []).map((subsystem) => ({
        index: subsystem.index,
        identifier: subsystem.identifier,
      }));
      debug('Custom Subsystems', detected);
    } catch (error) {
      debug('Custom RPC unavailable; continuing with stock ZMK Studio', error instanceof Error ? error.message : String(error));
    }

    const runtimeComboDetected = detected.find((subsystem) => subsystem.identifier === RUNTIME_COMBO_SUBSYSTEM_ID);
    let loadedCombos: RuntimeComboRecord[] = [];
    let loadedSettings: RuntimeComboGlobalSettings | null = null;
    let localComboError: string | null = null;

    if (runtimeComboDetected) {
      const result = await readRuntimeCombos(nextConnection, runtimeComboDetected.index);
      loadedCombos = result.combos;
      loadedSettings = result.settings;
      if (result.mode === 'indexed') {
        localComboError = `list_combos failed (${result.listError}); recovered ${loadedCombos.length} combo(s) via indexed fallback.`;
      }
    }

    const nextLayerNames = (keymapResponse.keymap?.getKeymap?.layers ?? []).map(
      (layer, index) => layer.name || `Layer ${index}`,
    );
    debug('Layer names loaded', nextLayerNames);

    const nextDeviceName = deviceInfoResponse.core?.getDeviceInfo?.name?.trim() || 'ZMK Keyboard';
    debug('Device info loaded', { name: nextDeviceName });
    setConnectedDeviceName(nextDeviceName);
    setKeyTesterStudioSnapshot({
      deviceName: nextDeviceName,
      physicalKeys: keys ?? [],
      baseLayer: keymapResponse.keymap?.getKeymap?.layers?.[0] ?? null,
    });

    setSubsystems(detected);
    setPhysicalKeys(keys);
    setLayerNames(nextLayerNames);
    setDeviceName(nextDeviceName);
    setCombos(loadedCombos);
    setComboSettings(loadedSettings);
    setComboError(localComboError);
    setStudioLocked(false);
    setMessage(runtimeComboDetected
      ? `Connected. Read ${loadedCombos.length} Runtime Combo(s).`
      : detected.length
        ? `Connected. ${detected.length} Custom Subsystem(s) detected.`
        : 'Connected. Standard ZMK Studio firmware.');
  }

  async function readStudioLockState(nextConnection: RpcConnection) {
    const response = await call_rpc(nextConnection, { core: { getLockState: true } });
    return response.core?.getLockState;
  }

  function createNewCombo() {
    if (nextFreeComboIndex === null) return;
    const keyPressBehavior = behaviorOptions?.find((option) => /key\s*press|keypress/i.test(option.displayName));
    const next: RuntimeComboRecord = {
      index: nextFreeComboIndex,
      name: `New Combo ${nextFreeComboIndex}`,
      keyPositions: [],
      behaviorId: keyPressBehavior?.id ?? 0,
      param1: 0,
      param2: 0,
      layerMask: 0,
      enabled: true,
      timeoutMs: comboSettings?.timeoutMs || 50,
      requirePriorIdleMs: comboSettings?.requirePriorIdleMs || 0,
      slowReleaseOverride: 0,
      source: 3,
    };
    setSelectedIndex(next.index);
    setDraft(next);
    setComboError(null);
    debug('New combo draft created', { index: next.index, maxCombos });
  }

  async function connectUsb() {
    setBusy(true);
    setComboError(null);
    setMessage('Opening USB serial connection…');
    let nextTransport: ClosableRpcTransport | null = null;
    let rpcAbort: AbortController | null = null;
    try {
      debug('Connect USB requested');
      nextTransport = await connectSerial();
      debug('Serial transport open', { label: nextTransport.label });
      rpcAbort = new AbortController();
      rpcAbortRef.current = rpcAbort;
      const nextConnection = create_rpc_connection(nextTransport, { signal: rpcAbort.signal });
      debug('RPC pipelines started with dedicated AbortSignal');

      void nextTransport.disconnected.then(() => {
        debug('Serial device disconnected');
        if (rpcAbort && !rpcAbort.signal.aborted) rpcAbort.abort('Serial device disconnected');
        if (rpcAbortRef.current === rpcAbort) rpcAbortRef.current = null;
        setTransport((current) => current === nextTransport ? null : current);
        setConnection((current) => current === nextConnection ? null : current);
        setSubsystems([]);
        setCombos([]);
        setComboSettings(null);
        setPhysicalKeys(null);
        setLayerNames([]);
        setDeviceName('');
        setComboError(null);
        setStudioLocked(false);
        setSelectedIndex(null);
        setDraft(null);
        setBusy(false);
        setMessage(fwUpdateActiveRef.current
          ? '書き込みモードに遷移中です。FW Update の手順を続けてください。'
          : 'Keyboard disconnected.');
      });

      const lockState = await readStudioLockState(nextConnection);
      debug('Studio lock state', lockState === 0 ? 'LOCKED' : 'UNLOCKED');

      setTransport(nextTransport);

      if (lockState === 0) {
        // Locked devices need the connection published so the unlock poll can run.
        // behaviorOptions remains disabled while studioLocked is true.
        setStudioLocked(true);
        setConnection(nextConnection);
        setMessage('Studio unlock required. Press the Studio Unlock key on the keyboard.');
        debug('Waiting for Studio unlock...');
      } else {
        // Finish bootstrap before publishing the connection to child components.
        // This prevents Keymap/Behavior effects from racing the initial RPC sequence.
        await loadStudioData(nextConnection);
        setConnection(nextConnection);
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      debug('Connection failed', text);
      setMessage(`Connection / RPC failed: ${text}`);
      if (rpcAbort && !rpcAbort.signal.aborted) rpcAbort.abort('Connection setup failed');
      rpcAbortRef.current = null;
      if (nextTransport) {
        try {
          await nextTransport.close();
          debug('Serial port released after connection failure');
        } catch (closeError) {
          debug('Serial close after connection failure failed', closeError instanceof Error ? closeError.message : String(closeError));
        }
      }
    } finally {
      setBusy(false);
    }
  }

  async function refreshCombos() {
    if (!connection || !runtimeCombo) return;
    setBusy(true);
    setComboError(null);
    try {
      const result = await readRuntimeCombos(connection, runtimeCombo.index);
      setCombos(result.combos);
      setComboSettings(result.settings);
      if (result.mode === 'indexed') setComboError(`list_combos failed (${result.listError}); indexed fallback succeeded.`);
      const selected = selectedIndex === null ? null : result.combos.find((combo) => combo.index === selectedIndex) ?? null;
      if (selected) selectCombo(selected);
      setMessage(`Refreshed ${result.combos.length} Runtime Combo(s).`);
    } catch (error) {
      setComboError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function saveDraft() {
    if (!connection || !runtimeCombo || !draft) return;
    if (draft.keyPositions.length < 2) {
      setComboError('Select at least two keys for a combo.');
      return;
    }
    if (!draft.behaviorId) {
      setComboError('Choose an output for the combo before saving.');
      return;
    }
    setBusy(true);
    setComboError(null);
    try {
      debug('Save flow begin', draft);
      const setPayload = await callRuntimeCombo(connection, runtimeCombo.index, encodeSetComboRequest(draft, false), `set_combo(${draft.index})`);
      debug('set_combo status', decodeStatusResponse(setPayload));
      const namePayload = await callRuntimeCombo(connection, runtimeCombo.index, encodeSetComboNameRequest(draft.index, draft.name, false), `set_combo_name(${draft.index})`);
      debug('set_combo_name status', decodeStatusResponse(namePayload));
      const saveStarted = performance.now();
      const savePayload = await callRuntimeCombo(connection, runtimeCombo.index, encodeSaveRequest(), 'save');
      debug('save status', { ...decodeStatusResponse(savePayload), elapsedMs: Math.round(performance.now() - saveStarted) });
      const result = await readRuntimeCombos(connection, runtimeCombo.index);
      setCombos(result.combos);
      setComboSettings(result.settings);
      const saved = result.combos.find((combo) => combo.index === draft.index) ?? null;
      if (saved) selectCombo(saved);
      setMessage(`Saved combo #${draft.index} and re-read ${result.combos.length} combo(s).`);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      debug('Save flow failed', text);
      setComboError(text);
      setMessage('Save failed. See Debug Console.');
    } finally {
      setBusy(false);
    }
  }

  async function disconnectUsb() {
    if (!transport) return;
    setBusy(true);
    setMessage('Disconnecting and releasing serial port…');
    debug('Disconnect requested');
    const currentTransport = transport;
    const currentConnection = connection;
    const rpcAbort = rpcAbortRef.current;
    try {
      debug('RPC pipelines stopping');
      if (rpcAbort && !rpcAbort.signal.aborted) rpcAbort.abort('Disconnected by user');
      rpcAbortRef.current = null;
      try { await currentConnection?.request_writable.close(); } catch { /* expected after abort */ }
      try { await currentConnection?.request_response_readable.cancel(); } catch { /* expected after abort */ }
      try { await currentConnection?.notification_readable.cancel(); } catch { /* expected after abort */ }
      debug('RPC pipelines stopped');
      debug('Serial transport closing');
      await currentTransport.close();
      debug('Serial port released');
      setMessage('Disconnected. Serial port released for another Studio.');
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      debug('Disconnect cleanup failed', text);
      setMessage(`Disconnected with cleanup warning: ${text}`);
    } finally {
      setTransport(null);
      setConnection(null);
      setSubsystems([]);
      setCombos([]);
      setComboSettings(null);
      setPhysicalKeys(null);
      setLayerNames([]);
      setDeviceName('');
      setComboError(null);
      setStudioLocked(false);
      setSelectedIndex(null);
      setDraft(null);
      setBusy(false);
    }
  }

  const title = activeTool === 'layer-viewer'
    ? 'Keymap'
    : activeTool === 'keymap-backup'
      ? 'Keymap'
      : activeTool === 'custom-settings'
        ? 'Custom Settings'
        : activeTool === 'lighting'
          ? 'Lighting'
          : activeTool === 'trackball'
            ? 'Trackball'
            : activeTool === 'battery-history'
              ? 'Battery History'
              : activeTool === 'fw-update'
                ? 'Firmware Update'
                : 'Runtime Combo';
  const description = activeTool === 'layer-viewer'
    ? 'View and edit the live firmware keymap, with PNG and PDF export.'
    : activeTool === 'keymap-backup'
      ? 'Backup the live keymap to JSON or restore a matching backup.'
      : activeTool === 'custom-settings'
        ? 'Edit typed settings exposed by firmware modules, then save or discard staged changes.'
        : activeTool === 'lighting'
          ? 'Tune ambient effects, reactive ripple, layer colors, and Bluetooth indicators with live preview.'
          : activeTool === 'trackball'
            ? 'Tune cursor and scroll speed profiles live through the runtime input processor.'
            : activeTool === 'battery-history'
              ? 'Read battery history persisted by the keyboard firmware.'
              : activeTool === 'fw-update'
                ? 'Update the firmware from the browser over USB.'
                : 'Create and tune Runtime Combos with a guided editor.';

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-brand">
          <button className="menu-toggle" type="button" onClick={() => setMenuOpen((value) => !value)} title={menuOpen ? 'Hide menu' : 'Show menu'}>☰</button>
          <div>
            <div className="eyebrow">ZMK firmware inspector</div>
            <h1>MyKeebStudio <small className="version-badge">v0.8</small></h1>
          </div>
        </div>
        <button className={connected ? 'button secondary' : 'button'} onClick={connected ? disconnectUsb : connectUsb} disabled={busy || (!connected && !serialSupported) || (!connected && fwUpdateActive)}>
          {busy ? 'Working…' : connected ? 'Disconnect' : fwUpdateActive ? 'FW 更新中…' : 'Connect USB'}
        </button>
      </header>

      <main className={`workspace ${menuOpen ? '' : 'menu-collapsed'}`}>
        {menuOpen && (
          <aside className="sidebar">
            <div className="section-title">Device</div>
            <div className="device-card">
              <span className={connected || fwUpdateActive ? 'status online' : 'status'} />
              <div><strong>{connected ? (deviceName || 'ZMK device connected') : fwUpdateActive ? '書き込みモード遷移中' : 'Not connected'}</strong><small>{message}</small></div>
            </div>
            <div className="section-title tool-title">Tools</div>
            <nav className="nav-list tool-nav">
              <button className={`nav-item ${activeTool === 'runtime-combo' ? 'active' : ''}`} onClick={() => setActiveTool('runtime-combo')}>Runtime Combo</button>
              <button className={`nav-item ${activeTool === 'layer-viewer' ? 'active' : ''}`} onClick={() => setActiveTool('layer-viewer')}>Keymap</button>
              <button className={`nav-item ${activeTool === 'keymap-backup' ? 'active' : ''}`} onClick={() => setActiveTool('keymap-backup')}>Keymap Backup</button>
              <button className={`nav-item ${activeTool === 'lighting' ? 'active' : ''}`} onClick={() => setActiveTool('lighting')} disabled={!lighting || !customSettings}>Lighting</button>
              <button className={`nav-item ${activeTool === 'custom-settings' ? 'active' : ''}`} onClick={() => setActiveTool('custom-settings')}>Custom Settings</button>
              <button className={`nav-item ${activeTool === 'trackball' ? 'active' : ''}`} onClick={() => setActiveTool('trackball')} disabled={!runtimeInput}>Trackball</button>
              <button className={`nav-item ${activeTool === 'battery-history' ? 'active' : ''}`} onClick={() => setActiveTool('battery-history')} disabled={!batteryHistory}>Battery History</button>
              <button className="nav-item" disabled>BLE Management</button>
              <button className="nav-item" disabled>PMW3610</button>
              <button className="nav-item" disabled>PAW3222</button>
              <button className={`nav-item ${activeTool === 'fw-update' ? 'active' : ''}`} onClick={() => setActiveTool('fw-update')} disabled={(!webFwUpdater || !customSettings) && !fwUpdateActive}>FW Update</button>
            </nav>
            <div className="section-title tool-title">RMK / Rynk</div>
            <nav className="nav-list tool-nav" aria-label="RMK tools">
              <button className="nav-item" onClick={() => { window.location.hash = '#rmk-keymap'; }}>RMK Keymap</button>
              <button className="nav-item" onClick={() => { window.location.hash = '#rmk-trackball'; }}>RMK Trackball</button>
              <button className="nav-item" onClick={() => { window.location.hash = '#rmk-backup'; }}>RMK Runtime Backup</button>
            </nav>
          </aside>
        )}

        <section className="content">
          <div className="content-header">
            <div><div className="eyebrow">Read / inspect / edit</div><h2>{connected || fwPanelVisible ? title : 'Connect your keyboard'}</h2><p>{description}</p></div>
            {connected && activeTool === 'runtime-combo' && runtimeCombo && (
              <div className="content-header-actions">
                <button className="button secondary" onClick={refreshCombos} disabled={busy}>Refresh</button>
                <button className="button" onClick={createNewCombo} disabled={busy || nextFreeComboIndex === null} title={nextFreeComboIndex === null ? `All ${maxCombos} combo slots are in use` : `Create combo #${nextFreeComboIndex}`}>
                  + New Combo
                </button>
              </div>
            )}
          </div>

          {fwPanelVisible && fwPanelProps ? (
            <FwUpdater
              connection={fwPanelProps.connection}
              customSettingsSubsystemIndex={fwPanelProps.customSettingsSubsystemIndex}
              moduleSubsystemIndex={fwPanelProps.moduleSubsystemIndex}
              nickeyBootSubsystemIndex={fwPanelProps.nickeyBootSubsystemIndex}
              onDebug={debug}
              connected={connected}
              onPlanActiveChange={(active, closed) => {
                fwUpdateActiveRef.current = active;
                setFwUpdateActive(active);
                if (active) setFwPanelLatched(true);
                if (closed) setFwPanelLatched(false);
                if (!active && !closed) setMessage('FW 更新が完了しました。Connect USB から再接続してください。');
              }}
            />
          ) : !connected ? (
            <div className="panel empty"><div><h3>USB connection</h3><p>Connect a ZMK Studio enabled keyboard with Chrome or Edge.</p></div></div>
          ) : studioLocked ? (
            <div className="panel empty">
              <div>
                <h3>ZMK Studio is locked</h3>
                <p>This keyboard requires Studio Unlock before keymap and behavior data can be read.</p>
                <p>Press the key mapped to <code>&amp;studio_unlock</code> on the keyboard. MyKeebStudio will continue automatically when it is unlocked.</p>
                <div className="actions">
                  <button className="button secondary" onClick={() => void disconnectUsb()} disabled={busy}>Disconnect</button>
                </div>
              </div>
            </div>
          ) : activeTool === 'layer-viewer' && connection ? (
            <LayerViewer
              connection={connection}
              physicalKeys={physicalKeys}
              behaviorOptions={behaviorOptions}
              onDebug={debug}
              onLayerNamesChanged={setLayerNames}
            />
          ) : activeTool === 'keymap-backup' && connection ? (
            <KeymapBackup connection={connection} onDebug={debug} />
          ) : activeTool === 'lighting' && connection ? (
            customSettings && lighting ? (
              <Lighting
                connection={connection}
                customSettingsSubsystemIndex={customSettings.index}
                lightingSubsystemIndex={lighting.index}
                layerNames={layerNames}
                onDebug={debug}
              />
            ) : (
              <div className="panel empty"><div><h3>Lighting unavailable</h3><p>This firmware does not advertise corne_lighting with Custom Settings.</p></div></div>
            )
          ) : activeTool === 'battery-history' && connection ? (
            batteryHistory ? (
              <ZmkBatteryHistory
                connection={connection}
                subsystemIndex={batteryHistory.index}
                japanese={typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('ja')}
                onDebug={debug}
              />
            ) : (
              <div className="panel empty"><div><h3>Battery History unavailable</h3><p>This firmware does not advertise zmk__battery_history. Confirm CONFIG_ZMK_BATTERY_HISTORY_STUDIO_RPC=y.</p></div></div>
            )
          ) : activeTool === 'custom-settings' && connection ? (
            customSettings ? (
              <CustomSettings
                connection={connection}
                customSettingsSubsystemIndex={customSettings.index}
                subsystems={subsystems}
                behaviorOptions={behaviorOptions}
                onDebug={debug}
              />
            ) : (
              <div className="panel empty"><div><h3>Custom Settings unavailable</h3><p>This firmware does not advertise cormoran_custom_settings.</p></div></div>
            )
          ) : activeTool === 'fw-update' ? (
            <div className="panel empty"><div><h3>Firmware Update unavailable</h3><p>This firmware does not advertise simplelab__web_fw_updater.</p></div></div>
          ) : activeTool === 'trackball' && connection ? (
            runtimeInput ? (
              <RuntimeInputProcessor
                connection={connection}
                subsystemIndex={runtimeInput.index}
                layerNames={layerNames}
                onDebug={debug}
              />
            ) : (
              <div className="panel empty"><div><h3>Trackball settings unavailable</h3><p>This firmware does not advertise cormoran_rip.</p></div></div>
            )
          ) : (
            <>
              <div className="status-strip panel">
                <span>ZMK Studio RPC live</span>
                <code>{transport?.label || 'unknown'}</code>
                {runtimeCombo && <code>{runtimeCombo.identifier} #{runtimeCombo.index}</code>}
                {runtimeCombo && <code>{combos.length}/{maxCombos} slots used</code>}
              </div>
              {comboError && <div className="notice">{comboError}</div>}
              {!runtimeCombo ? (
                <div className="panel empty"><div><h3>Runtime Combo unavailable</h3><p>This firmware does not advertise cormoran__runtime_combo.</p></div></div>
              ) : (
                <div className="runtime-grid guided-runtime-grid">
                  <section className="panel combo-panel">
                    <div className="panel-heading"><div><h3>Combos from firmware</h3><p>{combos.length} of {maxCombos} slot(s) used. Choose one to edit or create a new combo.</p></div></div>
                    <div className="combo-scroll-box">
                      {combos.length ? combos.map((combo) => (
                        <button className={`combo-row ${selectedIndex === combo.index ? 'selected' : ''}`} key={combo.index} onClick={() => selectCombo(combo)}>
                          <span><strong>#{combo.index} {combo.name || 'Unnamed combo'}</strong><small>{combo.keyPositions.length} keys · {combo.timeoutMs}ms · behavior #{combo.behaviorId}</small></span>
                          <span className={combo.enabled ? 'pill' : 'pill muted'}>{sourceLabel(combo.source)} / {combo.enabled ? 'On' : 'Off'}</span>
                        </button>
                      )) : <p>No Runtime Combos yet. Use “+ New Combo” to create the first one.</p>}
                    </div>
                  </section>

                  <section className="panel editor combo-editor-host">
                    {draft ? (
                      <ComboEditor draft={draft} setDraft={setDraft} physicalKeys={physicalKeys} behaviorOptions={behaviorOptions} busy={busy} onSave={() => void saveDraft()} />
                    ) : <div className="empty">Select a combo from the list or click “+ New Combo”.</div>}
                  </section>
                </div>
              )}
            </>
          )}
        </section>
      </main>
    </div>
  );
}
