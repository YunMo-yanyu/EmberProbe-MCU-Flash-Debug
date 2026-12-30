"use strict";

const { RadioUsb, radioError } = require("./xrdapRadioUsb");
const { ROLE, snapshot, changeRoute } = require("./xrdapRadioProtocol");
const { observedTargetIdentity, targetMatchesModel } = require("../chip/targetIdentity");
const { SYSTEM_CLOCK } = require("../samplingClock");
const { trustedSerial } = require("../hardware/probeConnection");
const { frontendConfiguration } = require("./frontendSettings");

const COMMAND = "mcu-vscode.xrdapRadioTarget";
const POLL_MS = 350;
const roleName = ["AUTO", "LOCAL", "HOST", "REMOTE"];
const mutable = "XRDAP_RADIO_MUTATION";
const unavailable = "XRDAP_RADIO_UNAVAILABLE";

function xrDevice(device) {
    return String(device?.vid).toLowerCase() === "1d50" && String(device?.pid).toLowerCase() === "6199";
}

function physicalSerial(connection) {
    const identity = connection.selectionIdentity;
    const device = connection.inventory?.devices?.find((item) => item.id === connection.deviceId);
    if (!xrDevice(device) || identity?.kind !== "usb" || identity.anonymous) return "";
    const serial = trustedSerial(device, "cmsis-dap");
    return serial && serial === identity.serial ? serial : "";
}

function secureUid(identity) {
    const uid = String(identity?.uid || "").toUpperCase();
    return /^[0-9A-F]{24}$/.test(uid) && !/^0+$|^F+$/.test(uid) ? uid : "";
}

class XrDapRadioManager {
    constructor(host, vscode, { usb = new RadioUsb(), clock = SYSTEM_CLOCK } = {}) {
        this.host = host;
        this.vscode = vscode;
        this.usb = usb;
        this.clock = clock;
        this.capable = new Set();
        this.compatible = new Map();
        this.pin = null;
        this.current = null;
        this.watched = null;
        this.resume = null;
        this.resuming = null;
        this.historyKey = "";
        this.timer = null;
        this.polling = false;
        this.closed = false;
        this.changing = false;
        this.missed = 0;
        this.bar = null;
    }

    tr(en, zh) {
        return this.host.language === "zh" ? zh : en;
    }

    async read(serial, list = false) {
        const state = await this.usb.run(serial, (request) => snapshot(request, list));
        this.capable.add(serial);
        return { ...state, serial };
    }

    enabled() {
        return (
            this.vscode.workspace.isTrusted &&
            (frontendConfiguration(this.vscode)?.get("xrdap.followRadio", true) ?? true)
        );
    }

    async prepare(connection, readOnly) {
        const serial = physicalSerial(connection);
        if (!serial || !this.enabled()) return null;
        let route;
        try {
            route = await this.read(serial);
        } catch (error) {
            // Legacy/no platform support leaves the existing connection path available. Do not downgrade a
            // previously identified multi-slot host on missing replies, disconnects or ambiguous STALL.
            if (!this.capable.has(serial) && ["XRDAP_RADIO_PLATFORM", "XRDAP_RADIO_UNSUPPORTED"].includes(error.code))
                return null;
            throw error;
        }
        this.noteRoute(route);
        if (route.mode === ROLE.REMOTE || route.safe || (route.mode === ROLE.HOST && !route.remote))
            throw radioError(
                unavailable,
                this.tr("The XR-DAP radio route is not available", "XR-DAP 当前无线目标不可用")
            );
        if (this.pin?.serial === serial && this.pin.key !== route.key)
            throw radioError(
                "XRDAP_RADIO_PIN_CHANGED",
                this.tr(
                    "XR-DAP target changed. Clear the optional pin or switch it back.",
                    "XR-DAP 已切换目标，请取消可选锁定或切回。"
                )
            );
        // A mutable route has no device-side lease common to all firmware. Polling is observation,
        // not a fence. Even RTT's normal receive path writes the target's read pointer.
        if (!readOnly)
            throw radioError(
                mutable,
                this.tr(
                    "Wireless follow cannot fence writes, flash, debug, or RTT. Use a dedicated wired probe for those operations.",
                    "跟随硬件无法保证写入、烧录、调试或 RTT 不跨槽。请用专用有线探针执行这些操作。"
                )
            );
        if (
            this.resuming &&
            (this.resuming.serial !== serial ||
                this.resuming.key !== route.key ||
                this.resuming.target !== connection.target ||
                this.resuming.elf !== this.elf())
        )
            throw radioError("XRDAP_RADIO_CHANGED", "XR-DAP route or ELF changed before automatic resume");
        const { key, mode, slot, peer, remote } = route;
        const expected = this.compatible.get(this.compatibilityKey({ serial, key }, connection.target));
        return { serial, key, mode, slot, peer, remote, expected, elf: this.elf() };
    }

    compatibilityKey(route, target, elf = this.elf()) {
        return JSON.stringify([route.serial, route.key, target, elf]);
    }

    elf() {
        return this.host._elfService?.cache?.elf?.sha256 || "";
    }

    async startCheck(session) {
        const route = session.options.xrdapRadioRoute;
        if (!route) return;
        const latest = await this.read(route.serial);
        this.assertRoute(route, latest);
        this.assertSession(session, route);
    }

    assertSession(session, route) {
        if (
            this.closed ||
            !this.enabled() ||
            session.stopped ||
            this.host._sampling.session !== session ||
            this.host._sampling.closing ||
            route.elf !== this.elf()
        )
            throw radioError("XRDAP_RADIO_CHANGED", "XR-DAP sampling or ELF changed during route verification");
    }

    assertRoute(expected, actual) {
        if (expected.key !== actual.key || actual.serial !== expected.serial)
            throw radioError(
                "XRDAP_RADIO_CHANGED",
                this.tr("XR-DAP active slot or peer changed", "XR-DAP 槽位或目标已改变")
            );
    }

    async confirm(session) {
        const route = session.options.xrdapRadioRoute;
        if (!route) {
            this.setHistoryScope(null);
            this.watched = null;
            this.resume = null;
            return;
        }
        const latest = await this.read(route.serial);
        this.assertRoute(route, latest);
        this.assertSession(session, route);
        const identity = observedTargetIdentity(session.options.targetCheck?.checkId);
        const modelOk = identity && targetMatchesModel(identity, session.options.target);
        if (latest.readyRole !== (route.remote ? 1 : 0) || !modelOk)
            throw radioError(
                unavailable,
                this.tr("The actual XR-DAP route or MCU could not be verified", "无法确认 XR-DAP 实际连接和目标芯片")
            );
        const elf = this.elf();
        if (elf && secureUid(identity)) {
            this.compatible.set(this.compatibilityKey(route, session.options.target, elf), identity);
            if (this.compatible.size > 32) this.compatible.delete(this.compatible.keys().next().value);
        }
        this.setHistoryScope(route);
        this.noteRoute(latest);
        this.watched = { session, route, target: session.options.target, elf };
        this.resume = null;
        session.xrdapRadioVerified = true;
    }

    setHistoryScope(route) {
        const historyKey = route ? JSON.stringify([route.serial, route.key]) : "";
        if (this.historyKey === historyKey) return;
        this.historyKey = historyKey;
        const host = this.host;
        host._runtimeSampleHold?.reset();
        host._latestSidebarSamples?.clear();
        host._sampling.flushSidebarSamples(true);
        host._webviewView?.webview.postMessage({ type: "debugSessionChanged", sessionId: historyKey });
        host._historyFeed.resetSessionTimestamps();
        for (const entry of host._livePanels.values()) {
            entry.latestSamples?.clear();
            if (entry._batchTimer) this.clock.cancel(entry._batchTimer);
            entry._batchTimer = null;
            entry._pendingScalars = [];
            entry._pendingComposites = [];
            host._historyFeed.discardAppend(entry);
            entry.historyRevision = (entry.historyRevision || 0) + 1;
            entry.post({ type: "debugSessionChanged", sessionId: historyKey, historyRevision: entry.historyRevision });
            host._historyFeed.configure(entry);
        }
    }

    noteRoute(route) {
        this.current = route;
        if (!this.bar && this.vscode.window.createStatusBarItem) {
            this.bar = this.vscode.window.createStatusBarItem(this.vscode.StatusBarAlignment?.Left, 21);
            this.bar.command = COMMAND;
        }
        if (this.bar) {
            const text = route.remote ? `ID ${route.slot + 1}` : roleName[route.mode];
            this.bar.text = `XR-DAP: ${text}${this.pin?.serial === route.serial ? " $(lock)" : ""}`;
            this.bar.tooltip = this.tr("Read or select the physical XR-DAP route", "查看或切换 XR-DAP 硬件槽位");
            this.bar.show();
        }
        this.schedule();
    }

    schedule() {
        if (this.closed || this.polling || this.timer !== null || !this.current) return;
        this.timer = this.clock.schedule(() => {
            this.timer = null;
            this.polling = true;
            void this.poll()
                .catch(console.error)
                .finally(() => {
                    this.polling = false;
                    this.schedule();
                });
        }, POLL_MS);
        this.timer?.unref?.();
    }

    async poll() {
        if (this.closed || this.changing || !this.current) return;
        const watched = this.watched?.session === this.host._sampling.session ? this.watched : null;
        if (!this.enabled()) {
            if (watched) await this.suspend(watched, false);
            this.resume = null;
            this.current = null;
            this.bar?.hide();
            return;
        }
        const serial = watched?.route.serial || this.current.serial;
        let route;
        try {
            route = await this.read(serial);
        } catch (error) {
            if (this.closed || this.changing || (this.current?.serial !== serial && !watched)) return;
            if (watched && this.host._sampling.session === watched.session) {
                watched.session.xrdapRadioVerified = false;
                if (++this.missed >= 2 || error.code === "XRDAP_RADIO_MISSING") await this.suspend(watched);
            } else {
                this.bar?.hide();
                if (!this.resume && (error.code === "XRDAP_RADIO_MISSING" || error.usbStatus === -4))
                    this.current = null;
            }
            return;
        }
        if (this.closed || this.changing || (this.current?.serial !== serial && !watched)) return;
        this.missed = 0;
        this.noteRoute(route);
        if (watched && this.host._sampling.session === watched.session) {
            if (route.key !== watched.route.key || route.readyRole !== (route.remote ? 1 : 0))
                await this.suspend(watched);
            else {
                watched.session.xrdapRadioVerified = true;
                return;
            }
        }
        await this.tryResume(route);
    }

    async suspend(watched, keepIntent = true) {
        const sampling = this.host._sampling;
        if (sampling.session !== watched.session) return;
        this.watched = null;
        watched.session.xrdapRadioVerified = false;
        this.host._probeConnectionService.markStale(watched.session);
        this.host._resolvedProbeConnection = null;
        this.host._writeAuthorization?.confirmations?.clear();
        this.host._peripheralWriteAuthorization?.confirmations?.clear();
        const preserveIntent = keepIntent && !!sampling.intent;
        const stop = sampling.stop({ discardPending: true, preserveIntent });
        if (preserveIntent) this.resume = { ...watched, generation: sampling._startGeneration };
        await stop;
        if (!sampling.session) this.setHistoryScope(null);
    }

    async tryResume(route) {
        const pending = this.resume;
        if (!pending || this.closed || route.serial !== pending.route.serial) return;
        const sampling = this.host._sampling;
        if (!sampling.intent || sampling._startGeneration !== pending.generation || this.elf() !== pending.elf) {
            this.resume = null;
            return;
        }
        if (
            sampling.stopPromise ||
            sampling.session ||
            this.host._probeCoordinator.anyActive() ||
            this.host._debugBridge.hasAnySession
        )
            return;
        if (this.pin?.serial === route.serial && this.pin.key !== route.key) return;
        if (
            route.mode === ROLE.REMOTE ||
            route.safe ||
            (route.mode === ROLE.HOST && !route.remote) ||
            !pending.elf ||
            !secureUid(this.compatible.get(this.compatibilityKey(route, pending.target)))
        ) {
            this.resume = null;
            await sampling.stop({ discardPending: true });
            void this.vscode.window.showInformationMessage(
                this.tr(
                    "XR-DAP switched targets. Verify your ELF and start Live Watch for the new target.",
                    "XR-DAP 已切换目标，请确认对应 ELF 后启动 Live Watch。"
                )
            );
            return;
        }
        this.resume = null;
        this.resuming = { serial: route.serial, key: route.key, target: pending.target, elf: pending.elf };
        try {
            await sampling.start(undefined, sampling.intervalMs, "restore", false);
        } catch {
            // Existing Live Watch start handling displays the connection error.
        } finally {
            this.resuming = null;
        }
    }

    async choose() {
        if (!this.enabled()) return;
        const { window } = this.vscode;
        try {
            if (this.changing || this.closed) throw radioError("XRDAP_RADIO_BUSY", "XR-DAP radio control is busy");
            const inventory = await this.host._connectedProbes.scan();
            const serials = inventory.devices
                .filter(xrDevice)
                .map((device) => trustedSerial(device, "cmsis-dap"))
                .filter(Boolean);
            const serial =
                serials.length === 1
                    ? serials[0]
                    : await window.showQuickPick([...new Set(serials)], {
                          title: this.tr("Select an XR-DAP USB probe", "选择 XR-DAP USB 探针")
                      });
            if (!serial) {
                if (!serials.length)
                    throw radioError(
                        "XRDAP_RADIO_MISSING",
                        this.tr("No USB XR-DAP with an exact serial number found", "未找到有可验证序列号的 USB XR-DAP")
                    );
                return;
            }
            if (this.closed || !this.enabled()) return;
            const before = await this.read(serial, true);
            if (!this.current || this.current.serial === serial) this.noteRoute(before);
            const choices = [
                { label: "LOCAL", mode: ROLE.LOCAL },
                { label: "AUTO", mode: ROLE.AUTO },
                ...before.peers.map((p) => ({
                    ...p,
                    mode: ROLE.HOST,
                    label: `ID ${p.slot + 1}${p.alias ? " · " + p.alias : ""}`,
                    description: p.slot === before.slot && before.remote ? this.tr("Active", "当前槽位") : ""
                })),
                { label: this.tr("Follow hardware (unpin)", "跟随硬件（取消锁定）"), control: "follow" },
                { label: this.tr("Pin current route (optional)", "锁定当前目标（可选）"), control: "pin" }
            ];
            const choice = await window.showQuickPick(choices, {
                title: `XR-DAP · ${serial} · ${roleName[before.mode]} · ID ${before.slot + 1}`
            });
            if (!choice || this.closed || !this.enabled()) return;
            if (choice.control) {
                const now = await this.read(serial);
                this.assertRoute(before, now);
                this.pin = choice.control === "pin" ? { serial, key: now.key } : null;
                this.noteRoute(now);
                return;
            }
            await this.select(before, choice);
        } catch (error) {
            void window.showErrorMessage(error.message);
        }
    }

    handleDisconnect(session) {
        if (this.watched?.session !== session || this.changing || this.closed) return false;
        void this.suspend(this.watched).catch(console.error);
        return true;
    }

    async select(before, choice) {
        if (this.changing || this.closed) throw radioError("XRDAP_RADIO_BUSY", "XR-DAP radio control is busy");
        this.changing = true;
        const host = this.host;
        const sampling = host._sampling;
        let lease;
        let resultingRoute;
        let failure;
        try {
            if (!this.enabled() || host._debugBridge.hasAnySession || host.debugLaunch.starting)
                throw radioError(
                    "XRDAP_RADIO_BUSY",
                    this.tr("Stop debug before switching XR-DAP targets", "切换前请停止调试")
                );
            if (
                choice.mode === before.mode &&
                (choice.mode !== ROLE.HOST || (choice.slot === before.slot && choice.peer === before.peer))
            ) {
                const now = await this.read(before.serial);
                this.assertRoute(before, now);
                this.noteRoute(now);
                return;
            }
            const watched =
                this.watched?.route.serial === before.serial && this.watched?.session === sampling.session
                    ? this.watched
                    : null;
            host._probeCoordinator.assertAvailable("backendSetup", watched ? ["liveWatch"] : []);
            if (watched) await this.suspend(watched);
            if (this.closed || !this.enabled()) return;
            lease = host._probeCoordinator.acquire("backendSetup");
            await host._probeCoordinator.waitForIdleRelease();
            if (this.closed || !this.enabled()) return;
            resultingRoute = await this.usb.run(before.serial, (request) => changeRoute(request, before, choice));
            resultingRoute.serial = before.serial;
            if (this.pin?.serial === before.serial) this.pin.key = resultingRoute.key;
            this.noteRoute(resultingRoute);
        } catch (error) {
            failure = error;
        } finally {
            lease?.release();
            this.changing = false;
        }
        if (resultingRoute) await this.tryResume(resultingRoute);
        if (failure) {
            // Do not assume that a failure left the old route intact. A partial mode change or
            // lost acknowledgement is reconciled by the watcher, never retried automatically.
            this.schedule();
            throw failure;
        }
    }

    dispose() {
        this.closed = true;
        if (this.timer !== null) this.clock.cancel(this.timer);
        this.bar?.dispose();
        this.usb.dispose();
    }
}

module.exports = { COMMAND, XrDapRadioManager, physicalSerial };
