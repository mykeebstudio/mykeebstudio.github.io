/**
 * zmk-feature-web-firmware-updater, the parts without a screen: what a keyboard with the module reports, where its newest
 * firmware is, the checks before writing, and the USB serial ports. Used by this module's page and by keeb-studio
 * (which copies this folder; see the README).
 *
 * The firmware (src/web_firmware_updater.c) registers custom settings in the "simplelab__web_fw_updater" namespace on each half:
 *   info "side=left;version=v2.1.2;compat=1", features "zfu1,rip-alt", product, bootloader, source
 *   ("gh:owner/repo" or "url:https://..."), and bootloader_request (1: reboot into the serial bootloader,
 *   2: erase the settings first). A half without Studio also answers on its own USB serial port (WINDOW_INFO).
 * How the settings are read and written is the app's (FwSettings): over its Studio connection.
 */
import {
  APP_START_FAMILY,
  uf2ToImage,
  type FirmwareImage,
} from "./serial-dfu";
import { t } from "./text";

export const WEB_FIRMWARE_UPDATER_SUBSYSTEM = "simplelab__web_fw_updater";
/** Split source: this half (the one the app is connected to), every half. */
export const SOURCE_LOCAL = 0,
  SOURCE_ALL = 0xffffffff;

export type Side = "left" | "right" | "unibody";
export interface HalfInfo {
  side: Side;
  version: string;
  compat: number;
  source: number;
  /**
   * A split central's "relay": true, it relays the other half's settings (so that half's info should arrive); false,
   * it does not (that half is known only once it is connected). Unset: a peripheral, a unibody, or an older firmware.
   */
  relay?: boolean;
}

/**
 * Reading and writing the module's custom settings, as the app's Studio connection does it. list: every half's value
 * of one key, or of every key when none is given (one request: the central's at once, a peripheral's through the split
 * relay); write: one half's int32 value.
 */
export interface FwSettings {
  list(key?: string): Promise<{ key: string; source: number; text: string }[]>;
  write(key: string, source: number, value: number): Promise<void>;
}

/** "a=1;b=x=y" → {a: "1", b: "x=y"} (a value may hold "=", as a URL can). */
export function fieldsOf(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of text.split(";")) {
    const at = part.indexOf("=");
    if (at > 0) out[part.slice(0, at)] = part.slice(at + 1);
  }
  return out;
}

/** "side=left;version=v2.1.2;compat=1[;relay=1]" → info (null if it is not one). */
export function parseInfo(text: string, source: number): HalfInfo | null {
  const f = fieldsOf(text);
  const compat = Number(f.compat);
  if (
    (f.side !== "left" && f.side !== "right" && f.side !== "unibody") ||
    !f.version ||
    !Number.isInteger(compat)
  )
    return null;
  const info: HalfInfo = { side: f.side, version: f.version, compat, source };
  if (f.relay === "1" || f.relay === "0") info.relay = f.relay === "1";
  return info;
}

/** How far apart the halves are: 'compat' may not work together, 'version' works but differs. */
export function compareHalves(
  halves: HalfInfo[]
): "same" | "version" | "compat" | "one" {
  if (halves.length < 2) return "one";
  const [a, b] = halves;
  return a.compat !== b.compat
    ? "compat"
    : a.version !== b.version
      ? "version"
      : "same";
}

/** Everything the keyboard reports. `central` is the half the app is connected to (null: none read). */
export interface KeyboardFw {
  halves: HalfInfo[];
  central: HalfInfo | null;
  features: string[];
  product: string;
  bootloader: string;
  source: string;
}

/**
 * The halves' info (the connected one first), and the rest from the connected half. The connected half always answers,
 * so a list without it was lost (seen right after connecting): read again, up to `retries` times.
 */
export async function readKeyboard(
  settings: FwSettings,
  retries = 2,
  retryMs = 500
): Promise<KeyboardFw> {
  // Every key in one list: each list waits for the other half's items to come through the relay, so reading the keys
  // one by one took seconds.
  let all = await settings.list();
  const halvesOf = (items: typeof all) =>
    items
      .filter((v) => v.key === "info")
      .map((v) => parseInfo(v.text, v.source))
      .filter((h): h is HalfInfo => !!h)
      .sort((a, b) => a.source - b.source);
  let halves = halvesOf(all);
  for (
    let i = 0;
    i < retries && !halves.some((h) => h.source === SOURCE_LOCAL);
    i++
  ) {
    await new Promise((r) => setTimeout(r, retryMs));
    all = await settings.list();
    halves = halvesOf(all);
  }
  const one = (key: string) =>
    all.find((v) => v.key === key && v.source === SOURCE_LOCAL)?.text ?? "";
  const features = one("features");
  return {
    halves,
    central: halves.find((h) => h.source === SOURCE_LOCAL) ?? null,
    features: features ? features.split(",") : [],
    product: one("product"),
    bootloader: one("bootloader"),
    source: one("source"),
  };
}

/** The other half of a split keyboard (null for a unibody one). */
export const otherSide = (s: Side): Side | null =>
  s === "right" ? "left" : s === "left" ? "right" : null;

/** Reboot one half (by split source) into the serial bootloader; wipe: erase its saved settings first. */
export async function requestBootloader(
  settings: FwSettings,
  source: number,
  wipe: boolean
): Promise<void> {
  try {
    await settings.write("bootloader_request", source, wipe ? 2 : 1);
  } catch (e) {
    // The half the app is connected to reboots soon after the request, and its answer may not get out before the
    // connection goes (over USB the call ends with an AbortError). Whether it worked shows next, when its
    // bootloader appears (or not).
    if (source === SOURCE_LOCAL && isDisconnect(e)) return;
    throw e;
  }
}

/** The call ended because the connection went away, not because the keyboard refused it. */
export function isDisconnect(e: unknown): boolean {
  // AbortError: the call was cut off (seen over USB). NetworkError: Web Serial's "device has been lost" and Web
  // Bluetooth's "GATT Server is disconnected". A refusal from the keyboard is neither.
  const name = (e as { name?: string } | null)?.name;
  return name === "AbortError" || name === "NetworkError";
}

/* --- where the newest firmware is --- */

/**
 * The folder of firmware.json for an update source: "gh:owner/repo" → https://owner.github.io/repo/ (the domain is
 * lower case; a repository named owner.github.io is the domain itself), "url:https://…" → that URL. null otherwise
 * (none, http, or something unknown).
 */
export function sourceFolder(source: string): string | null {
  const gh = /^gh:([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(source);
  if (gh) {
    const owner = gh[1].toLowerCase(),
      repo = gh[2];
    return repo.toLowerCase() === `${owner}.github.io`
      ? `https://${owner}.github.io/`
      : `https://${owner}.github.io/${repo}/`;
  }
  const url = /^url:(https:\/\/.+)$/.exec(source)?.[1];
  if (!url) return null;
  try {
    new URL(url);
  } catch {
    return null;
  }
  return url.endsWith("/") ? url : url + "/";
}

export interface FirmwareFile {
  artifact: string;
  kind: "keyboard" | "settings-reset";
  side: Side | null;
  role: "central" | "peripheral" | null;
  path: string;
  size: number;
  sha256: string;
  start: string;
}
export interface FirmwareManifest {
  product: string;
  tag: string;
  published: string;
  files: FirmwareFile[];
}
export interface ReadyFirmware {
  tag: string;
  side: Side;
  name: string;
  image: FirmwareImage;
}

const fileUrl = (folder: string, path: string) =>
  new URL(path, folder.endsWith("/") ? folder : folder + "/").toString();

/** A network failure ("Failed to fetch"), said with the site it could not reach. */
const unreachable = (url: string) =>
  t`${new URL(url).host} につながらないため、最新の FW を取れませんでした。ネットにつながっているか確かめてください`;

/** firmware.json of a folder; `product`: the keyboard's, refused when the list is another keyboard's. */
export async function fetchManifest(
  folder: string,
  product?: string
): Promise<FirmwareManifest> {
  const url = fileUrl(folder, "firmware.json");
  const r = await fetch(url, { cache: "no-store" }).catch(() => {
    throw Error(unreachable(url));
  });
  if (!r.ok) throw Error(t`最新の FW の一覧を取れませんでした（${r.status}）`);
  const manifest = (await r.json()) as FirmwareManifest;
  if (product && manifest.product && manifest.product !== product)
    throw Error(
      t`この一覧は「${manifest.product}」の FW です。このキーボード（${product}）には使えません`
    );
  return manifest;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(d)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * A .uf2 → image, refused unless its start is an application area we know and its UF2 family is
 * the chip that area belongs to (nRF52840 with a SoftDevice, or nRF52833 without one).
 */
export function imageOf(uf2: Uint8Array): FirmwareImage {
  const image = uf2ToImage(uf2);
  if (APP_START_FAMILY[image.start] !== image.family)
    throw Error(
      t`この FW の開始アドレス（0x${image.start.toString(16)}）は、このキーボードの書き込み用のものではありません`
    );
  return image;
}

// The version ends at the next ";" or at the string's terminating NUL in the image.
const HALF_INFO = new RegExp(
  `side=(left|right|unibody);version=([^;${String.fromCharCode(0)}]{1,64});compat=\\d+`
);

/**
 * The half a firmware image is built for, from the info text the module compiles into it ("side=left;version=…;
 * compat=1"); null when it has none (a firmware without the module).
 */
export function imageHalf(
  image: FirmwareImage
): { side: Side; version: string } | null {
  const text = new TextDecoder("latin1").decode(image.data);
  const m = HALF_INFO.exec(text);
  return m ? { side: m[1] as Side, version: m[2] } : null;
}

/** The keyboard definition's appEnd ("0xe4000") as a number. */
export const appEndOf = (
  d?: { firmware?: { appEnd?: string } } | null
): number | undefined => {
  const n = Number(d?.firmware?.appEnd);
  return d?.firmware?.appEnd && Number.isFinite(n) ? n : undefined;
};

/** A half's name in messages. */
export const sideName = (s: Side) =>
  s === "left" ? t("左手") : s === "right" ? t("右手") : t("キーボード");

/**
 * Refuse an image that would harm this half: one built for the other half (both halves would then be the central, or
 * neither), or one running past `appEnd` (the start of the settings storage, which the bootloader would let it overwrite).
 */
export function checkImage(
  image: FirmwareImage,
  side: Side,
  appEnd?: number
): void {
  const half = imageHalf(image);
  if (half && half.side !== side)
    throw Error(
      t`このファイルは${sideName(half.side)}用です。${sideName(side)}には書けません`
    );
  if (appEnd !== undefined && image.start + image.data.length > appEnd)
    throw Error(
      t("この FW は大きすぎます（設定の保存場所まで書いてしまいます）")
    );
}

/** Download one half's firmware of the list and check its site, size and SHA-256. */
export async function downloadHalf(
  folder: string,
  manifest: FirmwareManifest,
  side: Side,
  role: "central" | "peripheral"
): Promise<ReadyFirmware> {
  // A release may have both builds of a half: the one that talks to the computer and the one that does not.
  const file =
    manifest.files.find(
      (f) => f.kind === "keyboard" && f.side === side && f.role === role
    ) ??
    manifest.files.find(
      (f) => f.kind === "keyboard" && f.side === side && f.role === null
    );
  if (!file)
    throw Error(
      role === "central" && side !== "unibody"
        ? t`最新の版には、${sideName(side)}をパソコンとつなぐ組み合わせの FW がありません`
        : t`最新の FW に${sideName(side)}用のファイルがありません`
    );
  const url = fileUrl(folder, file.path);
  // Only from where the list is: the site shown as the source is then the one the firmware really comes from.
  if (new URL(url).origin !== new URL(folder).origin)
    throw Error(
      t(
        "最新の FW の一覧に、別のサイトのファイルが書かれています。書き込みをやめました"
      )
    );
  const r = await fetch(url, { cache: "no-store" }).catch(() => {
    throw Error(unreachable(url));
  });
  if (!r.ok) throw Error(t`FW をダウンロードできませんでした（${r.status}）`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length !== file.size || (await sha256(bytes)) !== file.sha256)
    throw Error(
      t("ダウンロードした FW が壊れています。もう一度試してください")
    );
  return {
    tag: manifest.tag,
    side,
    name: file.path.split("/").pop()!,
    image: imageOf(bytes),
  };
}

/* --- USB serial ports --- */

/**
 * The bootloader's serial mode: the LisM bootloader (shared ID 16C0:27DD), Adafruit's (239A: Feather, nice!nano…), or
 * Seeed's build of it on the XIAO nRF52840 (2886; by vendor only, since Seeed's builds differ in the product ID).
 */
export const BOOTLOADER_FILTERS: SerialPortFilter[] = [
  { usbVendorId: 0x16c0, usbProductId: 0x27dd },
  { usbVendorId: 0x239a },
  { usbVendorId: 0x2886 },
];
/** The keyboard's own USB (ZMK's 1D50:615E): the small serial port of a half without Studio. */
export const KEYBOARD_FILTERS: SerialPortFilter[] = [
  { usbVendorId: 0x1d50, usbProductId: 0x615e },
];

export const portMatches = (port: SerialPort, filters: SerialPortFilter[]) => {
  const i = port.getInfo();
  return filters.some(
    (f) =>
      f.usbVendorId === i.usbVendorId &&
      (f.usbProductId === undefined || f.usbProductId === i.usbProductId)
  );
};

/**
 * The port that appears after a half was asked to reboot into its bootloader: one this site may use (allowed before)
 * that was not there in `before`. Several new ones (another board's bootloader came up too) give null, so the person
 * picks; a port that was there before (another half or board already in its bootloader) is never taken.
 * With `filters` null (the bootloader search), a known bootloader ID wins; otherwise a single new port that is not
 * the keyboard's own is taken, since some bootloaders (e.g. XELBO's) use IDs outside BOOTLOADER_FILTERS.
 */
export async function newPort(
  filters: SerialPortFilter[] | null,
  waitMs: number,
  before: SerialPort[]
): Promise<SerialPort | null> {
  const until = Date.now() + waitMs;
  let logged = "";
  for (;;) {
    const fresh = (await navigator.serial.getPorts()).filter(
      (p) => !before.includes(p)
    );
    // Diagnostics: which granted ports appeared after the reboot request
    // (a bootloader CDC that was never granted does not show up here).
    const seen = fresh
      .map((p) => {
        const i = p.getInfo();
        return `${i.usbVendorId?.toString(16)}:${i.usbProductId?.toString(16)}`;
      })
      .join(",");
    if (seen !== logged) {
      logged = seen;
      console.info(`fw updater fresh ports: ${seen || "(none)"}`);
    }
    const known = fresh.filter((p) =>
      portMatches(p, filters ?? BOOTLOADER_FILTERS)
    );
    if (known.length === 1) return known[0];
    if (filters === null && known.length === 0) {
      const rest = fresh.filter((p) => !portMatches(p, KEYBOARD_FILTERS));
      if (rest.length === 1) return rest[0];
      if (rest.length > 1) return null;
    }
    if (known.length > 1 || Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** Send one line to a half's small serial port and return its one-line reply (the port is opened and closed). */
export async function askWindow(
  port: SerialPort,
  line: string,
  timeoutMs = 1500
): Promise<string> {
  await port.open({ baudRate: 115200 });
  const writer = port.writable!.getWriter(),
    reader = port.readable!.getReader();
  try {
    await port.setSignals({ dataTerminalReady: true }).catch(() => {});
    await writer.write(new TextEncoder().encode(line + "\n"));
    let text = "";
    const until = Date.now() + timeoutMs;
    while (!text.includes("\n")) {
      const left = until - Date.now();
      if (left <= 0)
        throw Error(
          t(
            "左手から応答がありません。この FW は USB での更新に対応していないかもしれません"
          )
        );
      const r = await Promise.race([
        reader.read(),
        new Promise<null>((res) => setTimeout(() => res(null), left)),
      ]);
      if (r === null) continue;
      if (r.done) break;
      text += new TextDecoder().decode(r.value);
    }
    return text.trim();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    writer.releaseLock();
    await port.close().catch(() => {});
  }
}

/**
 * The window's protocol (src/web_firmware_updater.c): every line starts with "zfu1 ". "zfu1 info" answers the half's info and a
 * nonce; "zfu1 boot <nonce>" / "zfu1 wipe <nonce>" reboot it into the bootloader (wipe: erase the settings first),
 * only with the nonce of the last info reply, once, within 10 s. Other text gets no answer.
 */
export const WINDOW_INFO = "zfu1 info";
export const WINDOW_OK = "zfu1 ok";
export const windowCommand = (what: "boot" | "wipe", nonce: string) =>
  `zfu1 ${what} ${nonce}`;

/** What a half says on its window: its info, the nonce, and what Studio would tell (older firmware: info only). */
export interface WindowInfo extends HalfInfo {
  nonce: string;
  product?: string;
  bootloader?: string;
  /** Where the newest firmware is ("gh:owner/repo" / "url:…"); `source` is the split source, as in HalfInfo. */
  updateSource?: string;
  features?: string[];
}

/** "zfu1 info side=left;version=…;compat=1;product=…;bootloader=…;source=…;features=…;nonce=1a2b3c4d" → WindowInfo. */
export function parseWindowReply(reply: string): WindowInfo | null {
  const prefix = "zfu1 info ";
  if (!reply.startsWith(prefix)) return null;
  const body = reply.slice(prefix.length),
    nonce = /;nonce=([0-9a-f]{8})$/.exec(body)?.[1];
  const info = parseInfo(body, SOURCE_LOCAL);
  if (!info || !nonce) return null;
  const f = fieldsOf(body),
    out: WindowInfo = { ...info, nonce };
  if (f.product) out.product = f.product;
  if (f.bootloader) out.bootloader = f.bootloader;
  if (f.source) out.updateSource = f.source;
  if (f.features) out.features = f.features.split(",");
  return out;
}

/**
 * The computer is a Mac: macOS may say a disk was not ejected properly while a half switches to or leaves its
 * bootloader. Nothing is wrong, and the page says so there.
 */
export function isMac(): boolean {
  if (typeof navigator === "undefined") return false;
  const n = navigator as Navigator & { userAgentData?: { platform?: string } };
  return /mac/i.test(
    n.userAgentData?.platform ?? n.platform ?? n.userAgent ?? ""
  );
}

/** Every half (both of a split keyboard, read) runs `tag`. */
export function upToDate(
  halves: HalfInfo[],
  tag: string | undefined,
  split: boolean
): boolean {
  return (
    !!tag &&
    halves.length === (split ? 2 : 1) &&
    halves.every((h) => h.version === tag)
  );
}

/** "2026-12-17T18:15:39Z" → "2026-12-18": a date and time in UTC (GitHub, firmware.json) as the viewer's own day. */
export function localDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
