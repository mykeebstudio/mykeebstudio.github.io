/**
 * The steps of an update over USB, without a screen: the connected half (the central, or a unibody keyboard) is asked
 * to reboot into its bootloader through the app's Studio connection, then written; a split keyboard's other half is
 * then plugged in, asked on its own small serial port, and written. A screen shows `step` and `error`, and calls
 * start (once), retry, pick (from a click: it opens the browser's port chooser) and peripheralPlugged.
 */
import { openDfuLine, serialDfu, type DfuProgress } from "./serial-dfu";
import {
  askWindow,
  checkImage,
  downloadHalf,
  fetchManifest,
  KEYBOARD_FILTERS,
  newPort,
  otherSide,
  parseWindowReply,
  portMatches,
  sideName,
  WINDOW_INFO,
  WINDOW_OK,
  windowCommand,
  type ReadyFirmware,
  type Side,
} from "./web-firmware-updater";
import { t } from "./text";

export interface UpdatePlan {
  /** The half the app is connected to. */
  central: Side;
  /** Where firmware.json is (sourceFolder of the keyboard's source); null when the files were chosen by hand. */
  folder: string | null;
  /** Chosen by hand (a test build): used instead of downloading. */
  files?: Partial<Record<Side, ReadyFirmware>>;
  /** Erase every half's settings before writing. */
  wipe: boolean;
  /** Where the application area ends: a longer image is refused. */
  appEnd?: number;
  /** The keyboard's product name: a list for another keyboard is refused. */
  product?: string;
  /** Reboot the connected half into the serial bootloader (through Studio, while still connected). */
  rebootCentral: (wipe: boolean) => Promise<void>;
  /** The demo: the same steps with nothing written (`tag`: the version it pretends to write). */
  demo?: { tag: string };
}

export type Step =
  | { at: "prepare" }
  | { at: "reboot"; side: Side }
  | { at: "pick"; side: Side; why: "bootloader" | "keyboard" }
  | { at: "write"; side: Side; progress: DfuProgress | null }
  | { at: "plug"; side: Side }
  | { at: "done" };

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Updater {
  step: Step = { at: "prepare" };
  error = "";
  firmware: Partial<Record<Side, ReadyFirmware>>;
  readonly peripheral: Side | null;
  private started = false;
  private resume: (() => Promise<void>) | null = null;
  /** The demo shows the first-time device choice once, as the real update does. */
  private demoPicked = false;
  /** The serial ports there just before a half was asked to reboot: its bootloader is the port that appears after. */
  private before: SerialPort[] = [];

  readonly plan: UpdatePlan;
  private readonly changed: () => void;

  constructor(plan: UpdatePlan, changed: () => void) {
    this.plan = plan;
    this.changed = changed;
    this.firmware = { ...plan.files };
    const other = otherSide(plan.central);
    // Hand-picked files may cover one half only (e.g. reflashing just the
    // connected half with a test build): then the other half is not part of
    // this update at all, instead of demanding its file too. Downloads
    // (no files) always fetch both halves.
    this.peripheral = plan.files && other && !plan.files[other] ? null : other;
  }

  private set(step: Step) {
    this.step = step;
    this.changed();
    if (step.at === "plug" && !this.plan.demo) this.watchPlug(step.side);
  }

  /**
   * While the other half is awaited: starts it as soon as it is plugged in, when the browser already may use its port
   * (an earlier update). No click: a keyboard that is also the pointing device cannot press 「…をつないだ」 then.
   */
  private watchPlug(side: Side) {
    if (!("serial" in navigator)) return;
    const timer = setInterval(async () => {
      if (this.step.at !== "plug" || this.busy) return clearInterval(timer);
      this.busy = true;
      try {
        for (const port of (await navigator.serial.getPorts()).filter((p) =>
          portMatches(p, KEYBOARD_FILTERS)
        )) {
          const info = parseWindowReply(
            await askWindow(port, WINDOW_INFO).catch(() => "")
          );
          if (
            info?.side === side &&
            (!info.product ||
              !this.plan.product ||
              info.product === this.plan.product)
          ) {
            clearInterval(timer);
            if (this.step.at === "plug") void this.peripheralPlugged(port);
            return;
          }
        }
      } finally {
        this.busy = false;
      }
    }, 1500);
  }
  /** A look for the plugged half is running (its ports are being asked). */
  private busy = false;

  /** Runs one stage; on failure keeps it to try again. */
  private async run(stage: () => Promise<void>) {
    this.error = "";
    this.resume = stage;
    this.changed();
    try {
      await stage();
    } catch (e) {
      this.error = (e as Error).message;
      this.changed();
    }
  }

  private async remember() {
    this.before =
      "serial" in navigator ? await navigator.serial.getPorts() : [];
  }

  private async write(side: Side, port: SerialPort | null) {
    const ready = this.firmware[side];
    if (!ready) throw Error(t`${sideName(side)}用の FW がありません`);
    this.set({ at: "write", side, progress: null });
    if (this.plan.demo || !port) {
      const total = 100;
      this.set({
        at: "write",
        side,
        progress: { phase: "erase", sent: 0, total },
      });
      await pause(900);
      for (let sent = 5; sent <= total; sent += 5) {
        this.set({
          at: "write",
          side,
          progress: { phase: "write", sent, total },
        });
        await pause(120);
      }
      return;
    }
    checkImage(ready.image, side, this.plan.appEnd);
    const line = await openDfuLine(port);
    try {
      await serialDfu(line, ready.image, (progress) =>
        this.set({ at: "write", side, progress })
      );
    } finally {
      await line.close();
    }
  }

  /** The bootloader's port: the one that appeared after the request; else the person picks it (needs a click). */
  private async bootloaderPort(side: Side, picked?: SerialPort) {
    if (this.plan.demo) {
      if (!this.demoPicked) {
        this.set({ at: "pick", side, why: "bootloader" });
        return;
      }
      await this.write(side, null);
    } else {
      // Never a port that was there before the request: that is another half or board already in its bootloader.
      if (picked && portMatches(picked, KEYBOARD_FILTERS)) {
        const info = picked.getInfo();
        throw Error(
          t`選んだのは通常起動中の${sideName(side)}です（VID=${info.usbVendorId?.toString(16)} PID=${info.usbProductId?.toString(16)}）。書き込みモードに入れていないようなので、もう一度試してください。一覧の他の項目や、UF2 ドライブが出ていないかも確認してください`
        );
      }
      if (picked && this.before.includes(picked))
        throw Error(
          t`選んだのは、書き込みモードにする前からつながっていた機器です。${sideName(side)}を選んでください`
        );
      const port =
        picked ?? (await newPort(null, 8000, this.before));
      if (!port) {
        this.set({ at: "pick", side, why: "bootloader" });
        return;
      }
      await this.write(side, port);
    }
    if (side === this.plan.central && this.peripheral)
      this.set({ at: "plug", side: this.peripheral });
    else this.set({ at: "done" });
  }

  /** Begin (once: a screen may call it twice, e.g. React's StrictMode while developing). */
  start(): Promise<void> {
    if (this.started) return Promise.resolve();
    this.started = true;
    const { plan } = this;
    return this.run(async () => {
      if (plan.demo) {
        this.set({ at: "prepare" });
        await pause(800);
        const image = {
          start: 0x26000,
          data: new Uint8Array(),
          family: 0xada52840,
        };
        const fw = (side: Side): ReadyFirmware => ({
          tag: plan.demo!.tag,
          side,
          name: "",
          image,
        });
        this.firmware = {
          [plan.central]: fw(plan.central),
          ...(this.peripheral
            ? { [this.peripheral]: fw(this.peripheral) }
            : {}),
        };
        this.set({ at: "reboot", side: plan.central });
        await pause(1000);
        await this.bootloaderPort(plan.central);
        return;
      }
      const missing =
        !this.firmware[plan.central] ||
        (this.peripheral && !this.firmware[this.peripheral]);
      if (missing) {
        this.set({ at: "prepare" });
        if (!plan.folder)
          throw Error(
            plan.files && !this.firmware[plan.central]
              ? t`${sideName(plan.central)}用の FW ファイルも選んでください（書き込みは接続中の手から始まります）`
              : t("書き込む FW がありません")
          );
        const manifest = await fetchManifest(plan.folder, plan.product);
        // Each half's build for its part: the connected half talks to the computer, the other to it.
        this.firmware = {
          [plan.central]: await downloadHalf(
            plan.folder,
            manifest,
            plan.central,
            "central"
          ),
        };
        if (this.peripheral)
          this.firmware[this.peripheral] = await downloadHalf(
            plan.folder,
            manifest,
            this.peripheral,
            "peripheral"
          );
      }
      this.set({ at: "reboot", side: plan.central });
      await this.remember();
      await plan.rebootCentral(plan.wipe);
      // From here a retry looks for the bootloader again: the central has left Studio already.
      this.resume = () => this.bootloaderPort(plan.central);
      await this.bootloaderPort(plan.central);
    });
  }

  /** Try the failed stage again. */
  retry(): Promise<void> {
    return this.resume ? this.run(this.resume) : this.start();
  }

  /** The other half, plugged in now: find its small serial port (asking "zfu1 info"), then reboot it with that reply's nonce. */
  peripheralPlugged(picked?: SerialPort): Promise<void> {
    const side = this.peripheral;
    if (!side) return Promise.resolve();
    return this.run(async () => {
      if (this.plan.demo) {
        this.set({ at: "reboot", side });
        await pause(1000);
        await this.bootloaderPort(side);
        return;
      }
      const candidates = picked
        ? [picked]
        : (await navigator.serial.getPorts()).filter((p) =>
            portMatches(p, KEYBOARD_FILTERS)
          );
      let found: SerialPort | null = null,
        wrongSide = false,
        otherProduct = "";
      for (const port of candidates) {
        const info = parseWindowReply(
          await askWindow(port, WINDOW_INFO).catch(() => "")
        );
        // A half of another keyboard (its product differs; an older firmware does not say it).
        if (
          info?.product &&
          this.plan.product &&
          info.product !== this.plan.product
        ) {
          otherProduct = info.product;
          continue;
        }
        if (info?.side === side) {
          found = port;
          break;
        }
        if (info) wrongSide = true;
      }
      if (!found) {
        if (picked)
          throw Error(
            otherProduct
              ? t`選んだのは別のキーボード（${otherProduct}）でした。このキーボードの${sideName(side)}をつないで選んでください`
              : wrongSide
                ? t`選んだのは${sideName(this.plan.central)}でした。${sideName(side)}をつないで選んでください`
                : t`${sideName(side)}から応答がありません。この FW は USB での更新に対応していないかもしれません`
          );
        this.set({ at: "pick", side, why: "keyboard" });
        return;
      }
      this.set({ at: "reboot", side });
      // A fresh nonce right before the command (it lasts 10 s), and the ports as they are before the reboot.
      const info = parseWindowReply(await askWindow(found, WINDOW_INFO));
      if (!info)
        throw Error(
          t`${sideName(side)}から応答がありません。この FW は USB での更新に対応していないかもしれません`
        );
      await this.remember();
      const reply = await askWindow(
        found,
        windowCommand(this.plan.wipe ? "wipe" : "boot", info.nonce)
      );
      if (reply !== WINDOW_OK)
        throw Error(t`${sideName(side)}が書き込みモードに入れませんでした`);
      this.resume = () => this.bootloaderPort(side);
      await this.bootloaderPort(side);
    });
  }

  /** The person picks the port the browser may use (the step says which); call from a click. */
  pick(): Promise<void> {
    const s = this.step;
    if (s.at !== "pick") return Promise.resolve();
    return this.run(async () => {
      if (this.plan.demo) {
        this.demoPicked = true;
        await this.bootloaderPort(s.side);
        return;
      }
      // No filter for the bootloader: some (e.g. XELBO's) use USB IDs outside
      // BOOTLOADER_FILTERS, and the chooser then shows nothing at all.
      const port = await navigator.serial.requestPort(
        s.why === "bootloader" ? {} : { filters: KEYBOARD_FILTERS }
      );
      const info = port.getInfo();
      console.info(
        `fw updater picked port VID=${info.usbVendorId?.toString(16)} PID=${info.usbProductId?.toString(16)}`
      );
      if (s.why === "bootloader") await this.bootloaderPort(s.side, port);
      else await this.peripheralPlugged(port);
    });
  }
}
