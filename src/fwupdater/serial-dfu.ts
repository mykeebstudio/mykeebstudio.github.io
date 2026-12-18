/**
 * Writes a ZMK application to the Adafruit nRF52 bootloader over its serial (CDC) DFU, from the browser (Web Serial).
 * A port of adafruit-nrfutil's legacy serial DFU (nordicsemi/dfu/dfu_transport_serial.py, init_packet.py, package.py,
 * crc16.py; https://github.com/adafruit/Adafruit_nRF52_nrfutil, BSD-3-Clause), for application images only:
 *   start (mode: application, sizes) → wait for the erase → init packet → 512-byte data packets → stop.
 * Each packet is SLIP framed with Nordic's 4-byte HCI header and a CRC16; the bootloader answers each with an ack.
 *
 * The init packet is made here from the image (dfu version 0.5: CRC16 of the image), so a release needs only the .uf2.
 * Its SoftDevice requirement is the one the image is built for (0x26000 → S140 6.1.1, 0x27000 → 7.3.0), so the
 * bootloader itself refuses an image that would not start on its SoftDevice.
 */
import { t } from "./text";

/**
 * UF2 families of nRF52 application images (Adafruit_nRF52_Bootloader README: 0xADA52840 is
 * nRF52840, 0x621E937A is nRF52833; the XELBO build's UF2 carries the latter).
 */
const UF2_FAMILY_NRF52840 = 0xada52840;
const UF2_FAMILY_NRF52833 = 0x621e937a;

/**
 * SoftDevice firmware ID (sd-req) for each application start. 6.1.1: Nordic DevZone; 7.3.0:
 * Adafruit's README. 0x1000 is an application with no SoftDevice (XELBO / nRF52833, Zephyr BLE):
 * sd-req 0xFFFE accepts any SoftDevice, i.e. makes no SoftDevice demand.
 */
export const SOFTDEVICE_FWID: Readonly<Record<number, number>> = {
  0x1000: 0xfffe,
  0x26000: 0x00b6,
  0x27000: 0x0123,
};
export const SOFTDEVICE_NAME: Readonly<Record<number, string>> = {
  0x1000: "none",
  0x26000: "S140 6.1.1",
  0x27000: "S140 7.3.0",
};

/** The UF2 family an application start belongs to, so a wrong-chip image is refused. */
export const APP_START_FAMILY: Readonly<Record<number, number>> = {
  0x1000: UF2_FAMILY_NRF52833,
  0x26000: UF2_FAMILY_NRF52840,
  0x27000: UF2_FAMILY_NRF52840,
};

export interface FirmwareImage {
  /** Address of the first byte (the application start). */
  start: number;
  /** Contiguous bytes from `start`; gaps are 0xFF (erased flash). */
  data: Uint8Array;
  /** UF2 family ID of the image (which chip it is built for). */
  family: number;
}

/** A UF2 for an nRF52840 / nRF52833 application area → one contiguous image. */
export function uf2ToImage(uf2: Uint8Array): FirmwareImage {
  if (!uf2.length || uf2.length % 512)
    throw Error(
      t("UF2 ファイルではありません（大きさが 512 バイト単位ではありません）")
    );
  const view = new DataView(uf2.buffer, uf2.byteOffset, uf2.byteLength);
  const blocks: { addr: number; bytes: Uint8Array }[] = [];
  let imageFamily: number | undefined;
  for (let off = 0; off < uf2.length; off += 512) {
    const u32 = (i: number) => view.getUint32(off + i, true);
    if (
      u32(0) !== 0x0a324655 ||
      u32(4) !== 0x9e5d5157 ||
      u32(508) !== 0x0ab16f30
    )
      throw Error(t("UF2 ファイルではありません"));
    const flags = u32(8),
      addr = u32(12),
      size = u32(16),
      family = u32(28);
    if (flags & 1) continue; // not for the main flash
    if (
      !(flags & 0x2000) ||
      (family !== UF2_FAMILY_NRF52840 && family !== UF2_FAMILY_NRF52833) ||
      (imageFamily !== undefined && family !== imageFamily)
    )
      throw Error(t("nRF52840 / nRF52833 用の UF2 ではありません"));
    imageFamily = family;
    if (!size || size > 476) throw Error(t("UF2 のブロックが壊れています"));
    blocks.push({ addr, bytes: uf2.subarray(off + 32, off + 32 + size) });
  }
  if (!blocks.length) throw Error(t("UF2 が空です"));
  const start = Math.min(...blocks.map((b) => b.addr)),
    end = Math.max(...blocks.map((b) => b.addr + b.bytes.length));
  if (end - start > 1024 * 1024) throw Error(t("UF2 の範囲が広すぎます"));
  const data = new Uint8Array(end - start).fill(0xff);
  for (const b of blocks) data.set(b.bytes, b.addr - start);
  return { start, data, family: imageFamily! };
}

/** CRC-16/CCITT-FALSE as Nordic's bootloader computes it (crc16.py): poly 0x1021, init 0xFFFF. */
export function crc16(data: Uint8Array, crc = 0xffff): number {
  for (const b of data) {
    crc = ((crc >> 8) & 0xff) | ((crc << 8) & 0xff00);
    crc ^= b;
    crc ^= (crc & 0xff) >> 4;
    crc ^= (crc << 12) & 0xffff;
    crc ^= ((crc & 0xff) << 5) & 0xffff;
  }
  return crc & 0xffff;
}

/** The init packet (dfu 0.5): device type 0x0052 (Adafruit), revision, app version, sd-req, CRC16 of the image. */
export function initPacket(image: FirmwareImage): Uint8Array {
  const fwid = SOFTDEVICE_FWID[image.start];
  if (fwid === undefined)
    throw Error(
      t`この FW の開始アドレス（0x${image.start.toString(16)}）は、どの SoftDevice 用か分かりません`
    );
  const out = new Uint8Array(2 + 2 + 4 + 2 + 2 + 2),
    v = new DataView(out.buffer);
  v.setUint16(0, 0x0052, true); // ADAFRUIT_DEVICE_TYPE: the bootloader refuses anything else
  v.setUint16(2, 0xffff, true); // device revision: checked only for SoftDevice / bootloader updates
  v.setUint32(4, 0xffffffff, true); // application version: not checked
  v.setUint16(8, 1, true); // one required SoftDevice
  v.setUint16(10, fwid, true);
  v.setUint16(12, crc16(image.data), true);
  return out;
}

const SLIP_END = 0xc0,
  SLIP_ESC = 0xdb,
  SLIP_ESC_END = 0xdc,
  SLIP_ESC_ESC = 0xdd;

/** One HCI packet, SLIP framed (HciPacket in dfu_transport_serial.py). seq: 1..7, 0 (wraps at 8). */
export function hciPacket(seq: number, payload: Uint8Array): Uint8Array {
  const len = payload.length;
  const header = [
    seq | (((seq + 1) % 8) << 3) | (1 << 6) | (1 << 7),
    14 | ((len & 0x0f) << 4),
    (len & 0x0ff0) >> 4,
  ];
  header.push((~(header[0] + header[1] + header[2]) + 1) & 0xff);
  const body = new Uint8Array(4 + len + 2);
  body.set(header, 0);
  body.set(payload, 4);
  const crc = crc16(body.subarray(0, 4 + len));
  body[4 + len] = crc & 0xff;
  body[5 + len] = crc >> 8;
  const out = [SLIP_END];
  for (const b of body) {
    if (b === SLIP_END) out.push(SLIP_ESC, SLIP_ESC_END);
    else if (b === SLIP_ESC) out.push(SLIP_ESC, SLIP_ESC_ESC);
    else out.push(b);
  }
  out.push(SLIP_END);
  return Uint8Array.from(out);
}

const u32le = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
};
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

const DFU_INIT_PACKET = 1,
  DFU_START_PACKET = 3,
  DFU_DATA_PACKET = 4,
  DFU_STOP_DATA_PACKET = 5,
  DFU_UPDATE_MODE_APP = 4;
const PACKET_SIZE = 512,
  PAGE_SIZE = 4096;
const PAGE_ERASE_MS = 89.7,
  PAGE_WRITE_MS = (PAGE_SIZE / 4) * 0.1;
const ACK_TIMEOUT_MS = 1000;
// Tries per packet before giving up (the bootloader itself retries its own packets 5 times).
const SEND_ATTEMPTS = 4;

/** The serial line, as much as serialDfu needs (a Web Serial port in the app, a fake in tests). */
export interface DfuLine {
  write(bytes: Uint8Array): Promise<void>;
  /** Next bytes received, or null after `timeoutMs` without any. */
  read(timeoutMs: number): Promise<Uint8Array | null>;
}

export interface DfuProgress {
  phase: "erase" | "write" | "done";
  sent: number;
  total: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function serialDfu(
  line: DfuLine,
  image: FirmwareImage,
  onProgress?: (p: DfuProgress) => void,
  wait: (ms: number) => Promise<void> = sleep
): Promise<void> {
  const init = initPacket(image);
  let seq = 0,
    first = true;
  let pending: number[] = [];
  // The bootloader acks every packet with the sequence number it expects next (bootloader:
  // hci_transport.c): one it already has, or a broken one, is dropped and answered the same way. So a
  // packet is through when the ack names the one after it; else it is sent again (a lost packet or
  // ack used to stop the write and leave the half in its bootloader). null: no ack in time.
  const awaitAck = async (): Promise<number | null> => {
    // An ack is a 4-byte HCI header between two SLIP_END bytes; skip until two ends arrive.
    const deadline = Date.now() + ACK_TIMEOUT_MS;
    for (;;) {
      const start = pending.indexOf(SLIP_END),
        end = start < 0 ? -1 : pending.indexOf(SLIP_END, start + 1);
      if (end > start + 1) {
        const header = pending[start + 1];
        pending = pending.slice(end + 1);
        return (header >> 3) & 0x07;
      }
      if (end === start + 1) {
        pending = pending.slice(end);
        continue;
      } // empty frame: the next frame starts here
      const left = deadline - Date.now();
      if (left <= 0) return null;
      const chunk = await line.read(left);
      if (chunk) pending.push(...chunk);
    }
  };
  let packets = 0;
  const send = async (payload: Uint8Array) => {
    let next = (seq + 1) % 8;
    packets++;
    for (let attempt = 1; ; attempt++) {
      await line.write(hciPacket(next, payload));
      const ack = await awaitAck();
      if (ack === (next + 1) % 8) {
        seq = next;
        first = false;
        return;
      }
      // A half left in its bootloader by an earlier, broken write still counts from there: take its
      // number (from the first ack only, so a stray ack later cannot skip a packet).
      if (first && ack !== null) next = ack;
      console.warn(
        `[serial-dfu] packet ${packets}: ${ack === null ? "no ack" : `ack ${ack}, sent ${next}`} (attempt ${attempt})`
      );
      if (attempt >= SEND_ATTEMPTS)
        throw Error(
          t(
            "キーボードから応答がありません（書き込みモードになっているか確かめてください）"
          )
        );
    }
  };
  const total = image.data.length;
  onProgress?.({ phase: "erase", sent: 0, total });
  await send(
    concat(
      u32le(DFU_START_PACKET),
      u32le(DFU_UPDATE_MODE_APP),
      u32le(0),
      u32le(0),
      u32le(total)
    )
  );
  await wait(
    Math.max(500, (Math.floor(total / PAGE_SIZE) + 1) * PAGE_ERASE_MS)
  );
  await send(concat(u32le(DFU_INIT_PACKET), init, new Uint8Array(2)));
  for (let i = 0, n = 0; i < total; i += PACKET_SIZE, n++) {
    await send(
      concat(u32le(DFU_DATA_PACKET), image.data.subarray(i, i + PACKET_SIZE))
    );
    onProgress?.({
      phase: "write",
      sent: Math.min(i + PACKET_SIZE, total),
      total,
    });
    // Every 8 packets (one 4 KB page) the nRF52 erases and writes flash with the CPU stopped.
    if (n % 8 === 0) await wait(PAGE_WRITE_MS);
  }
  await wait(PAGE_WRITE_MS);
  await send(u32le(DFU_STOP_DATA_PACKET));
  onProgress?.({ phase: "done", sent: total, total });
}

/** A Web Serial port as a DfuLine: 115200 baud, no flow control, DTR on (as adafruit-nrfutil opens it). */
export async function openDfuLine(
  port: SerialPort
): Promise<DfuLine & { close(): Promise<void> }> {
  await port.open({ baudRate: 115200 });
  await port.setSignals({ dataTerminalReady: true }).catch(() => {});
  await sleep(100);
  const writer = port.writable!.getWriter(),
    reader = port.readable!.getReader();
  let reading: Promise<ReadableStreamReadResult<Uint8Array>> | null = null;
  return {
    async write(bytes) {
      await writer.write(bytes);
    },
    async read(timeoutMs) {
      reading ??= reader.read();
      const timer = new Promise<null>((r) =>
        setTimeout(() => r(null), timeoutMs)
      );
      const result = await Promise.race([reading, timer]);
      if (!result) return null;
      reading = null;
      if (result.done) throw Error(t("キーボードとの接続が切れました"));
      return result.value ?? new Uint8Array();
    },
    async close() {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      writer.releaseLock();
      await port.close().catch(() => {});
    },
  };
}
