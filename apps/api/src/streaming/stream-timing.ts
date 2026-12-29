/** Shared transport heartbeat policy; unrelated to dashboard action deadlines. */
export const STREAM_HEARTBEAT_MS = 15_000;
/** Initial provider readiness deadline. */
export const STREAM_FIRST_BYTE_TIMEOUT_MS = 180_000;
/** Node timers overflow beyond signed 32-bit milliseconds. */
export const MAX_NODE_TIMER_MS = 2_147_483_647;

/** Match Claude's per-read budget. Only provider bytes count, never local heartbeats. */
export async function readProviderBytes(reader: ReadableStreamDefaultReader<Uint8Array>) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const idle = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error('Upstream idle timeout')), STREAM_FIRST_BYTE_TIMEOUT_MS);
		timer.unref();
	});
	try {
		while (true) {
			const chunk = await Promise.race([reader.read(), idle]);
			if (chunk.done || chunk.value.byteLength) return chunk;
		}
	} finally {
		clearTimeout(timer);
	}
}
