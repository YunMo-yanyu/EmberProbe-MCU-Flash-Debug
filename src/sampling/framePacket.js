"use strict";

// A dense XR-DAP poll window has one stable schema. Sparse ticks, errors and
// host reads keep the original representation, including diagnostics.
function packFrames(frames) {
    const first = frames?.[0]?.samples;
    if (!first?.length || frames.length * first.length < 32 || first.length > 32) return null;
    const columns = first.map((s) => ({ name: s.name, size: s.bytes?.length, address: s.address }));
    if (columns.some((c) => !c.size || c.size > 8)) return null;
    const stride = columns.reduce((n, c) => n + 1 + c.size, 0);
    const data = new Uint8Array(stride * frames.length),
        times = new Float64Array(frames.length);
    let p = 0;
    for (let i = 0; i < frames.length; i++) {
        const { t, samples } = frames[i];
        if (samples.length !== first.length || !Number.isFinite(t)) return null;
        times[i] = t;
        for (let j = 0; j < samples.length; j++) {
            const s = samples[j],
                c = columns[j];
            if (
                s.name !== c.name ||
                s.failed !== false ||
                s.bytes?.length !== c.size ||
                s.runtimeTree ||
                s.diagnostic ||
                s.t != null ||
                typeof s.graph !== "boolean" ||
                typeof s.sidebar !== "boolean" ||
                (s.address != null && !s.fixedSidebar)
            )
                return null;
            if (s.fixedSidebar) {
                if (c.address != null && c.address !== s.address) return null;
                c.address = s.address;
            }
            data[p++] = Number(s.graph) + 2 * Number(s.sidebar) + 4 * Number(!!s.fixedSidebar);
            data.set(s.bytes, p);
            p += c.size;
        }
    }
    return { columns, data, times };
}

function unpackFrames({ columns, data, times }) {
    let p = 0;
    const frames = [];
    for (const t of times) {
        const samples = [];
        for (const { name, size, address } of columns) {
            const flags = data[p++];
            const bytes = data.subarray(p, p + size);
            p += size;
            samples.push({
                name,
                bytes,
                failed: false,
                graph: !!(flags & 1),
                sidebar: !!(flags & 2),
                ...(flags & 4 ? { address, fixedSidebar: true } : {})
            });
        }
        frames.push({ t, samples });
    }
    return frames;
}
module.exports = { packFrames, unpackFrames };
