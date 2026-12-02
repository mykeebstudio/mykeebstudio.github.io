/**
 * ESB-HID dongle settings — custom Studio RPC protocol.
 *
 * The dongle firmware (Zephyr, no ZMK) exposes a ZMK Studio custom subsystem
 * with the identifier `mykeeb__esb_dongle` on its passthrough CDC endpoint.
 * MyKeebStudio calls it through the standard custom subsystem RPC
 * (`custom.call` with the subsystem index), exactly like the BLE management
 * subsystem (`mykeeb__ble_management`). The payloads are the hand-rolled
 * protobuf messages defined here; see
 * docs/DONGLE_SETTINGS_FIRMWARE_GUIDE.md for the firmware-side contract.
 *
 * Request message (one command per call, selected by field number):
 *   field 1: get_slots           (empty message)
 *   field 2: set_active          { field 1: uint32 slot index }
 *   field 3: delete_slot         { field 1: uint32 slot index }
 *   field 4: open_pairing_window (empty message)
 *
 * Response message:
 *   field 1: slots state         (answer to get_slots)
 *   field 2: command result      { field 1: sint32 status, field 2: state }
 *   field 3: error               { field 1: sint32 status }
 *
 * State message:
 *   field 1: uint32 active_slot
 *   field 2: bool   pairing_window_open
 *   field 3: Slot   slots (repeated)
 *
 * Slot message:
 *   field 1: uint32 index
 *   field 2: bool   used
 *   field 3: string name (UTF-8, empty when the slot is unused)
 *   field 4: bool   connected (ESB link currently up with that keyboard)
 */

export const DONGLE_SETTINGS_SUBSYSTEM_ID = 'mykeeb__esb_dongle';

export type DongleSlot = {
  index: number;
  used: boolean;
  name: string;
  connected: boolean;
};

export type DongleSettingsState = {
  activeSlot: number;
  pairingWindowOpen: boolean;
  slots: DongleSlot[];
};

export type DongleCommandResult = {
  status: number;
  state: DongleSettingsState;
};

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v) byte |= 0x80;
    bytes.push(byte);
  } while (v);
  return bytes;
}

function fieldVarint(field: number, value: number, includeZero = false): number[] {
  if (!includeZero && value === 0) return [];
  return [...encodeVarint(field << 3), ...encodeVarint(value)];
}

function fieldBytes(field: number, bytes: number[] | Uint8Array): number[] {
  const value = Array.from(bytes);
  return [...encodeVarint((field << 3) | 2), ...encodeVarint(value.length), ...value];
}

function messageWithIndex(field: number, index: number) {
  return new Uint8Array(fieldBytes(field, fieldVarint(1, index, true)));
}

export const encodeDongleGetSlotsRequest = () => new Uint8Array([0x0a, 0x00]);
export const encodeDongleSetActiveRequest = (index: number) => messageWithIndex(2, index);
export const encodeDongleDeleteSlotRequest = (index: number) => messageWithIndex(3, index);
export const encodeDongleOpenPairingWindowRequest = () => new Uint8Array([0x22, 0x00]);

class Reader {
  private pos = 0;
  constructor(private readonly bytes: Uint8Array) {}
  get done() { return this.pos >= this.bytes.length; }

  uint32(): number {
    let value = 0;
    let shift = 0;
    while (this.pos < this.bytes.length) {
      const byte = this.bytes[this.pos++];
      value |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value >>> 0;
      shift += 7;
      if (shift > 35) throw new Error('Invalid protobuf varint');
    }
    throw new Error('Unexpected end of protobuf varint');
  }

  sint32(): number {
    const value = this.uint32();
    return (value >>> 1) ^ -(value & 1);
  }

  bytesValue(): Uint8Array {
    const length = this.uint32();
    const end = this.pos + length;
    if (end > this.bytes.length) throw new Error('Invalid protobuf length');
    const value = this.bytes.subarray(this.pos, end);
    this.pos = end;
    return value;
  }

  skip(wireType: number) {
    if (wireType === 0) { this.uint32(); return; }
    if (wireType === 2) { this.bytesValue(); return; }
    if (wireType === 5) { this.pos += 4; return; }
    if (wireType === 1) { this.pos += 8; return; }
    throw new Error(`Unsupported protobuf wire type ${wireType}`);
  }
}

const textDecoder = new TextDecoder();

function emptyState(): DongleSettingsState {
  return { activeSlot: 0, pairingWindowOpen: false, slots: [] };
}

function decodeSlotMessage(bytes: Uint8Array): DongleSlot {
  const reader = new Reader(bytes);
  const slot: DongleSlot = { index: 0, used: false, name: '', connected: false };

  while (!reader.done) {
    const tag = reader.uint32();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 0) slot.index = reader.uint32();
    else if (field === 2 && wire === 0) slot.used = reader.uint32() !== 0;
    else if (field === 3 && wire === 2) slot.name = textDecoder.decode(reader.bytesValue());
    else if (field === 4 && wire === 0) slot.connected = reader.uint32() !== 0;
    else reader.skip(wire);
  }

  return slot;
}

function decodeStateMessage(bytes: Uint8Array): DongleSettingsState {
  const reader = new Reader(bytes);
  const state = emptyState();

  while (!reader.done) {
    const tag = reader.uint32();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 0) state.activeSlot = reader.uint32();
    else if (field === 2 && wire === 0) state.pairingWindowOpen = reader.uint32() !== 0;
    else if (field === 3 && wire === 2) state.slots.push(decodeSlotMessage(reader.bytesValue()));
    else reader.skip(wire);
  }

  state.slots.sort((a, b) => a.index - b.index);
  return state;
}

function decodeCommandMessage(bytes: Uint8Array): DongleCommandResult {
  const reader = new Reader(bytes);
  let statusCode = 0;
  let state = emptyState();

  while (!reader.done) {
    const tag = reader.uint32();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 0) statusCode = reader.sint32();
    else if (field === 2 && wire === 2) state = decodeStateMessage(reader.bytesValue());
    else reader.skip(wire);
  }

  return { status: statusCode, state };
}

function decodeErrorMessage(bytes: Uint8Array): number {
  const reader = new Reader(bytes);
  let status = -1;
  while (!reader.done) {
    const tag = reader.uint32();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 0) status = reader.sint32();
    else reader.skip(wire);
  }
  return status;
}

export function decodeDongleSlotsResponse(bytes: Uint8Array): DongleSettingsState {
  const reader = new Reader(bytes);
  while (!reader.done) {
    const tag = reader.uint32();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) return decodeStateMessage(reader.bytesValue());
    if (field === 3 && wire === 2) {
      const status = decodeErrorMessage(reader.bytesValue());
      throw new Error(`Dongle settings RPC error ${status}`);
    }
    reader.skip(wire);
  }
  throw new Error('Dongle settings returned no slot state');
}

export function decodeDongleCommandResponse(bytes: Uint8Array): DongleCommandResult {
  const reader = new Reader(bytes);
  while (!reader.done) {
    const tag = reader.uint32();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 2 && wire === 2) return decodeCommandMessage(reader.bytesValue());
    if (field === 3 && wire === 2) {
      const status = decodeErrorMessage(reader.bytesValue());
      throw new Error(`Dongle settings RPC error ${status}`);
    }
    reader.skip(wire);
  }
  throw new Error('Dongle settings returned no command result');
}
