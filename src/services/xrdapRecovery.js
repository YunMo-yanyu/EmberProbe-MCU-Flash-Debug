"use strict";
const { cli, SERIAL, route, verify } = require("./xrdapRadio");

// Keep the original rolling limit. If a single outage fills its window,
// wait for capacity instead of terminating the subscription immediately.
const RETRY_DELAYS_MS = [600, 2200, 3800, 10000, 10000, 10000];
const WINDOW_MS = 30000;
const MAX_ATTEMPTS = 3;
const FAST_RECOVERY_MS = 60000;
const OFFLINE_POLL_MS = 30000;

const setupOpcodes = new Map([
    ["DAP_Connect(SWD)", "02"],
    ["DAP_TransferConfigure", "04"],
    ["DAP_WriteABORT", "08"],
    ["DAP_SWJ_Clock", "11"],
    ["DAP_SWJ_Sequence", "12"],
    ["DAP_SWD_Configure", "13"]
]);

function isSetupFailure(message) {
    const reply = /^(DAP_[A-Za-z_()]+) (?:失败：|failed: )([0-9A-F]{2}) FF$/u.exec(message);
    return Boolean(reply && setupOpcodes.get(reply[1]) === reply[2]);
}

function trimAttempts(session, now) {
    session._radioAttempts = session._radioAttempts.filter((t) => now - t < WINDOW_MS);
}

function wait(session, ms) {
    return new Promise((resolve) => {
        const finish = () => {
            session.clock.cancel(timer);
            session._cancelRadioWait = null;
            resolve(undefined);
        };
        const timer = session.clock.schedule(finish, ms);
        session._cancelRadioWait = finish;
    });
}

function isWirelessSession(session) {
    const { serial, remoteIdentity, kind } = session.options.selectionIdentity || {};
    const uid = session._radioUid;
    return Boolean(
        kind === "usb" &&
            SERIAL.test(serial) &&
            session.spec === "usb:" + serial &&
            /^HOST\/[0-7]\/[A-F0-9]{12}\/[A-F0-9]{8}$/.test(remoteIdentity) &&
            /^[A-F0-9]{24}$/.test(uid) &&
            !/^(0+|F+)$/.test(uid)
    );
}

// Only recover a hardware subscription. Never replay the failed command or a pending write.
async function recoverRadio(session, error, subscription, { fromReadFailure = false } = {}) {
    const { serial, remoteIdentity } = session.options.selectionIdentity || {};
    const uid = session._radioUid;
    const radioDisconnect = error?.code === "XRDAP_STATUS" && error.command === 0x85 && error.status === 0xff;
    const readFailure = fromReadFailure && error?.code === "XRDAP_SAMPLE_READ_FAILED";
    if (
        (!radioDisconnect && !readFailure) ||
        !isWirelessSession(session) ||
        (!fromReadFailure && session.recoveringReads) ||
        session.stopped
    )
        throw error;
    const start = session._nowMs();
    trimAttempts(session, start);

    session._pendingRadio = null;
    session._reconnecting = true;
    session.invalidateTarget();
    session._cancelHostPoll();
    session._subscription = null;
    const startT = subscription.lastT ?? session.clock.now();
    const paused = () => {
        if (session.stopped) return true;
        if (session.samplingEnabled && session._compiled) return false;
        // No open handle while paused. Resume through the same route and UID checks.
        session._pendingRadio = { error, startT };
        return true;
    };
    try {
        session.handlers.onStatus?.({ key: "live.xrdapReconnecting", severity: "warning" });
        for (let index = 0; ; index++) {
            if (!(await session._closeHandle())) throw error;
            if (paused()) return;
            const now = session._nowMs();
            trimAttempts(session, now);
            const available =
                session._radioAttempts.length >= MAX_ATTEMPTS ? session._radioAttempts[0] + WINDOW_MS : now;
            const delay = RETRY_DELAYS_MS[index] ?? OFFLINE_POLL_MS;
            const slow = index >= RETRY_DELAYS_MS.length || Math.max(now + delay, available) > start + FAST_RECOVERY_MS;
            const waitMs = Math.ceil(Math.max(slow ? OFFLINE_POLL_MS : delay, available - now));
            await wait(session, waitMs);
            if (paused()) return;
            verify(await route(session.options.radioRun || cli, serial), remoteIdentity);
            if (paused()) return;
            const attempt = session._nowMs();
            trimAttempts(session, attempt);
            if (session._radioAttempts.length >= MAX_ATTEMPTS) throw error;
            session._radioAttempts.push(attempt);
            let connectingSwd = false;
            try {
                const handle = await session.native.open(session.spec, session.options.openTimeoutMs || 2500);
                session._handle = handle;
                if (session.stopped) return;
                connectingSwd = true;
                await session.native.connectSwd(handle, session.clockHz);
                connectingSwd = false;
                if (session.stopped) return;
                const info = await session.native.info(handle);
                if (
                    info.version !== 2 ||
                    info.features !== session._radioFeatures ||
                    info.maxItems !== session._radioMaxItems
                )
                    throw new Error("XR-DAP 探针能力已变化，请重新连接。");
            } catch (err) {
                // Only accept the exact DAP_ERROR for the current SWD setup operation.
                const setupUnavailable = connectingSwd && err.code === "XRDAP_PROTOCOL" && isSetupFailure(err.message);
                const unavailable =
                    setupUnavailable ||
                    ["XRDAP_IO", "XRDAP_TIMEOUT"].includes(err.code) ||
                    (err.code === "XRDAP_STATUS" && err.status === 0xff);
                if (
                    unavailable ||
                    (!slow && index + 1 < RETRY_DELAYS_MS.length && ["XRDAP_TARGET", "XRDAP_STATUS"].includes(err.code))
                )
                    continue;
                throw err;
            }
            if (session.stopped) return;
            try {
                await session._checkTargetIdentity(session._handle, uid);
            } catch (err) {
                if (err.code === "XRDAP_STATUS" && err.status === 0xff && err.command === 0x81) continue;
                throw err;
            }
            if (session.stopped) return;
            if (!session.samplingEnabled || !session._compiled) return;
            const priorReadRecovery = session._readRecovery;
            if (fromReadFailure) session._readRecovery = null;
            try {
                await session._startSamplingLocked();
            } catch (err) {
                if (fromReadFailure) session._readRecovery = priorReadRecovery;
                if (
                    !session._subscription &&
                    err.code === "XRDAP_STATUS" &&
                    err.status === 0xff &&
                    err.command === 0x83
                )
                    continue;
                throw err;
            }
            if (session.stopped) return;
            session._radioRecoveries++;
            session.handlers.onSampleGap?.(
                {
                    startT,
                    endT: Math.max(startT, session.clock.now()),
                    batches: 0,
                    sidebar: true,
                    reason: "xrdap-reconnect"
                },
                subscription.delivery
            );
            session.handlers.onStatus?.({ key: "sb.sampling" });
            return;
        }
    } catch (err) {
        await session._closeHandle();
        throw err;
    } finally {
        session.invalidateTarget();
        session._reconnecting = false;
    }
}
module.exports = { isWirelessSession, recoverRadio };
