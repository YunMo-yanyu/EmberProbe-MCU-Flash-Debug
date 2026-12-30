"use strict";

const { loadKoffi } = require("../hardware/serialTransport");
const { SYSTEM_CLOCK } = require("../samplingClock");

const VID = 0x1d50;
const PID = 0x6199;
const SERIAL = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i;

function radioError(code, message) {
    return Object.assign(new Error(message), { code });
}

function asyncCall(fn, ...args) {
    return new Promise((resolve, reject) =>
        fn.async(...args, (error, value) => (error ? reject(error) : resolve(value)))
    );
}

function usbResult(rc) {
    if (rc < 0) throw Object.assign(radioError("XRDAP_RADIO_USB", `XR-DAP USB error ${rc}`), { usbStatus: rc });
    return rc;
}

function requestPort(transfer, clock = SYSTEM_CLOCK) {
    // After an acknowledged OUT but uncertain IN, consume only our outstanding response before reuse.
    // On ambiguous OUT failure we cannot take another application's reply.
    let outstanding = false;
    async function receive() {
        const deadline = clock.monotonicMs() + 500;
        do {
            const answer = await transfer(0xc1, 2, Buffer.alloc(96));
            if (answer.length) {
                outstanding = false;
                return answer;
            }
            await new Promise((resolve) => clock.schedule(resolve, 5));
        } while (clock.monotonicMs() < deadline);
        throw radioError("XRDAP_RADIO_TIMEOUT", "XR-DAP USB control reply timed out");
    }
    return async (data) => {
        if (outstanding) await receive();
        try {
            const sent = await transfer(0x41, 1, data);
            if (sent.length !== data.length)
                throw radioError("XRDAP_RADIO_USB", "XR-DAP USB control request was incomplete");
        } catch (error) {
            if (error.usbStatus === -9)
                throw radioError("XRDAP_RADIO_STALL", "XR-DAP USB control port stalled or is busy");
            throw error;
        }
        outstanding = true;
        return receive();
    };
}

function loadUsb() {
    if (process.platform !== "linux") return null;
    const koffi = loadKoffi();
    let lib;
    try {
        lib = koffi.load("libusb-1.0.so.0");
    } catch {
        return null;
    }
    const descriptor = koffi.struct({
        bLength: "uint8",
        bDescriptorType: "uint8",
        bcdUSB: "uint16",
        bDeviceClass: "uint8",
        bDeviceSubClass: "uint8",
        bDeviceProtocol: "uint8",
        bMaxPacketSize0: "uint8",
        idVendor: "uint16",
        idProduct: "uint16",
        bcdDevice: "uint16",
        iManufacturer: "uint8",
        iProduct: "uint8",
        iSerialNumber: "uint8",
        bNumConfigurations: "uint8"
    });
    const endpoint = koffi.struct({
        bLength: "uint8",
        bDescriptorType: "uint8",
        address: "uint8",
        attributes: "uint8",
        maxPacketSize: "uint16",
        interval: "uint8",
        refresh: "uint8",
        synchAddress: "uint8",
        extra: "void *",
        extraLength: "int"
    });
    const alternate = koffi.struct({
        bLength: "uint8",
        bDescriptorType: "uint8",
        number: "uint8",
        setting: "uint8",
        endpointCount: "uint8",
        class: "uint8",
        subclass: "uint8",
        protocol: "uint8",
        iInterface: "uint8",
        endpoints: koffi.pointer(endpoint),
        extra: "void *",
        extraLength: "int"
    });
    const iface = koffi.struct({ alternates: koffi.pointer(alternate), count: "int" });
    const config = koffi.struct({
        bLength: "uint8",
        bDescriptorType: "uint8",
        totalLength: "uint16",
        count: "uint8",
        value: "uint8",
        iConfiguration: "uint8",
        attributes: "uint8",
        maxPower: "uint8",
        interfaces: koffi.pointer(iface),
        extra: "void *",
        extraLength: "int"
    });
    const init = lib.func("int libusb_init(_Out_ void **ctx)");
    const exit = lib.func("void libusb_exit(void *ctx)");
    const list = lib.func("intptr_t libusb_get_device_list(void *ctx, _Out_ void **items)");
    const freeList = lib.func("void libusb_free_device_list(void *list, int unref)");
    const describe = lib.func("libusb_get_device_descriptor", "int", ["void *", koffi.out(koffi.pointer(descriptor))]);
    const activeConfig = lib.func("int libusb_get_active_config_descriptor(void *dev, _Out_ void **out)");
    const freeConfig = lib.func("void libusb_free_config_descriptor(void *config)");
    const open = lib.func("int libusb_open(void *dev, _Out_ void **out)");
    const close = lib.func("void libusb_close(void *handle)");
    const getString = lib.func(
        "int libusb_get_string_descriptor_ascii(void *handle, uint8 index, uint8 *buf, int len)"
    );
    const control = lib.func(
        "int libusb_control_transfer(void *handle, uint8 reqType, uint8 req, uint16 value, uint16 index, uint8 *data, uint16 len, uint timeout)"
    );

    function dapInterface(dev) {
        const out = [null];
        usbResult(activeConfig(dev, out));
        try {
            const c = koffi.decode(out[0], config);
            const ids = new Set();
            for (const entry of koffi.decode(c.interfaces, iface, c.count)) {
                for (const alt of koffi.decode(entry.alternates, alternate, entry.count)) {
                    if (alt.class !== 255 || alt.setting !== 0 || alt.endpointCount < 2) continue;
                    const bulk = koffi
                        .decode(alt.endpoints, endpoint, alt.endpointCount)
                        .filter((e) => (e.attributes & 3) === 2);
                    if (bulk.some((e) => e.address & 128) && bulk.some((e) => !(e.address & 128))) ids.add(alt.number);
                }
            }
            if (ids.size !== 1)
                throw radioError(
                    "XRDAP_RADIO_INTERFACE",
                    "XR-DAP DAPv2 USB interface could not be identified uniquely"
                );
            return [...ids][0];
        } finally {
            freeConfig(out[0]);
        }
    }

    return {
        async open(serial) {
            const ctx = [null];
            usbResult(init(ctx));
            const devices = [null];
            let match;
            try {
                const count = usbResult(Number(list(ctx[0], devices)));
                for (const dev of count ? koffi.decode(devices[0], "void *", count) : []) {
                    const desc = {};
                    if (
                        describe(dev, desc) !== 0 ||
                        desc.idVendor !== VID ||
                        desc.idProduct !== PID ||
                        !desc.iSerialNumber
                    )
                        continue;
                    const out = [null];
                    usbResult(open(dev, out));
                    try {
                        const str = Buffer.alloc(256);
                        const length = usbResult(
                            await asyncCall(getString, out[0], desc.iSerialNumber, str, str.length)
                        );
                        if (str.toString("utf8", 0, length) !== serial) continue;
                        const interfaceNumber = dapInterface(dev);
                        if (match)
                            throw radioError("XRDAP_RADIO_USB", "More than one XR-DAP has the selected USB serial");
                        match = { handle: out[0], interfaceNumber };
                        out[0] = null;
                    } finally {
                        if (out[0]) close(out[0]);
                    }
                }
                if (!match) throw radioError("XRDAP_RADIO_MISSING", "The selected XR-DAP USB probe is not connected");
                const { handle, interfaceNumber } = match;
                return {
                    request: requestPort(async (type, command, buffer) => {
                        const length = usbResult(
                            await asyncCall(
                                control,
                                handle,
                                type,
                                command,
                                0,
                                interfaceNumber,
                                buffer,
                                buffer.length,
                                100
                            )
                        );
                        return buffer.subarray(0, length);
                    }),
                    close() {
                        close(handle);
                        exit(ctx[0]);
                    }
                };
            } catch (error) {
                if (match) close(match.handle);
                if (devices[0]) freeList(devices[0], 1);
                devices[0] = null;
                exit(ctx[0]);
                throw error;
            } finally {
                if (devices[0]) freeList(devices[0], 1);
            }
        }
    };
}

// Reuse a handle for the selected physical device and serialize the entire EP0 command sequence,
// even when a monitoring tick and the command palette act at the same time. No interface claim.
class RadioUsb {
    constructor(load = loadUsb) {
        this.load = load;
        this.usb = undefined;
        this.queue = Promise.resolve();
        this.port = null;
        this.serial = "";
        this.closed = false;
    }
    run(serial, work) {
        if (!SERIAL.test(serial))
            return Promise.reject(radioError("XRDAP_RADIO_USB", "An exact XR-DAP USB serial is required"));
        const run = this.queue.then(async () => {
            if (this.closed) throw radioError("XRDAP_RADIO_USB", "XR-DAP radio control is closed");
            if (this.usb === undefined) this.usb = this.load();
            if (!this.usb)
                throw radioError("XRDAP_RADIO_PLATFORM", "Native XR-DAP radio control requires Linux and libusb 1.0");
            if (this.port && this.serial !== serial) this.closePort();
            if (!this.port) {
                this.port = await this.usb.open(serial);
                this.serial = serial;
            }
            try {
                return await work(this.port.request);
            } catch (error) {
                if (error.usbStatus === -4) this.closePort();
                throw error;
            }
        });
        this.queue = run.catch(() => {});
        return run;
    }
    closePort() {
        this.port?.close();
        this.port = null;
        this.serial = "";
    }
    dispose() {
        this.closed = true;
        void this.queue.then(() => this.closePort());
    }
}

module.exports = { RadioUsb, radioError, requestPort };
