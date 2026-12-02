# Dongle Settings firmware integration guide

This document describes how the ESB-HID dongle firmware exposes its slot
registry to **MyKeebStudio → Dongle Settings**.

It is the firmware-side contract for the UI implemented in
`src/DongleSettings.tsx` / `src/DongleSettingsPortal.tsx`, with the wire
encoding living in `src/dongleSettingsProtocol.ts`. The design mirrors the
existing BLE Management feature (`mykeeb__ble_management`), which manages
ZMK BLE profiles on the keyboard side; Dongle Settings manages the ESB
keyboard slots on the receiver (dongle) side instead.

## What MyKeebStudio expects

The dongle already terminates a ZMK Studio RPC endpoint on its USB CDC
interface for passthrough. In addition to forwarding, the dongle firmware
registers **one custom subsystem of its own**:

- Subsystem identifier: **`mykeeb__esb_dongle`**
- Discovered through the standard `custom.list_custom_subsystems` call.
- All requests/responses below travel as the opaque `payload` of
  `custom.call` for that subsystem index, encoded as the protobuf messages
  defined in this document (proto3 wire format, no `.proto` file needed —
  the Studio encodes/decodes by hand, like the BLE management protocol).

The Dongle Settings nav item stays disabled unless the connected device
publishes this subsystem, so keyboards without it are unaffected.

## Message schema

### Request (Studio → dongle)

One command per call, selected by the field number (oneof-style):

| Field | Name                  | Body                                             |
| ----- | --------------------- | ------------------------------------------------ |
| 1     | `get_slots`           | empty message                                    |
| 2     | `set_active`          | message: field 1 = `uint32` slot index           |
| 3     | `delete_slot`         | message: field 1 = `uint32` slot index           |
| 4     | `open_pairing_window` | empty message                                    |

### Response (dongle → Studio)

| Field | Name    | Body                                                              |
| ----- | ------- | ----------------------------------------------------------------- |
| 1     | `slots` | State message (answer to `get_slots` only)                        |
| 2     | `result`| Command result: field 1 = `sint32` status, field 2 = State      |
| 3     | `error` | Error: field 1 = `sint32` status (request itself was rejected)   |

Every mutating command answers with field 2 carrying the **full updated
state**, so the UI never needs a follow-up read. Status `0` means success;
any non-zero status is a firmware-defined error code and the returned state
must reflect the (unchanged or partially applied) registry truthfully.

### State message

| Field | Type     | Meaning                                                        |
| ----- | -------- | -------------------------------------------------------------- |
| 1     | `uint32` | `active_slot` — index of the slot whose keyboard is forwarded  |
| 2     | `bool`   | `pairing_window_open` — a pairing window is currently open     |
| 3     | `Slot`   | repeated, one entry per slot, in index order                   |

### Slot message

| Field | Type     | Meaning                                                          |
| ----- | -------- | ---------------------------------------------------------------- |
| 1     | `uint32` | `index` (0-based)                                                |
| 2     | `bool`   | `used` — a keyboard is registered in this slot                   |
| 3     | `string` | `name` — the registered keyboard's device name (UTF-8)           |
| 4     | `bool`   | `connected` — the ESB link with that keyboard is currently up    |

## Semantics the firmware must implement

- **Slots**: one Slot entry per registry slot (4 on the current dongle
  registry), always all of them, used or not. `name` is the name stored at
  pairing time; it may be empty for a used slot (UI shows "(unnamed)").
- **`get_slots`**: read-only snapshot of the registry + link state.
- **`set_active`**: make the given slot the active (forwarded) keyboard,
  using the same release/re-inject contract as an automatic failover
  switch. Reject with a non-zero status when the slot index is out of
  range or the slot is unused; state must not change in that case.
- **`delete_slot`**: erase the registration in the given slot (the
  keyboard must pair again). If the deleted slot was active, the firmware
  picks the new active slot by its usual rule (e.g. most recent surviving
  registration) and reports it in the returned state. Reject out-of-range
  indexes with a non-zero status.
- **`open_pairing_window`**: open a pairing window with the same behaviour
  as the boot pairing window (first free slot, 60 s timeout, candidate
  pinning, auto-assign on the headless dongle). If a window is already
  open, either keep it (return success) or reject with a non-zero status;
  the returned state's `pairing_window_open` must be accurate either way.
  A completed pairing is not pushed to the Studio — the UI learns about it
  on the next `get_slots` refresh.
- **Persistence**: changes made through these commands go through the
  normal registry save path (NVS), identical to pairings learned over the
  air. Nothing about the on-disk registry format changes.

## Limits and notes

- Keep payloads small: the whole State message for 4 slots with 17-byte
  names stays well under 128 bytes, comfortably inside the custom
  subsystem payload limits used by ZMK Studio transports.
- Names are stored in the registry in a 17-byte field (16 visible chars +
  NUL); the wire format is a plain protobuf string, so longer names would
  still decode — the firmware-side storage is the limiting factor.
- The subsystem is served by the dongle itself, not relayed to a keyboard:
  when Studio is connected through the dongle passthrough, the dongle must
  answer `mykeeb__esb_dongle` calls locally and must not forward them over
  the ESB link.
