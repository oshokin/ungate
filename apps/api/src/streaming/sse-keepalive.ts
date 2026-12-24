import { MAX_NODE_TIMER_MS, STREAM_HEARTBEAT_MS } from './stream-timing';

/** Downstream activity, not upstream tool deltas, resets Cursor's idle clock. */
export class SseKeepalive {
	private timer: ReturnType<typeof setInterval> | undefined;
	private lastOutputAt = Date.now();

	constructor(
		private readonly emit: () => void,
		private readonly intervalMs = STREAM_HEARTBEAT_MS
	) {
		if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > MAX_NODE_TIMER_MS) {
			throw new Error('Invalid SSE keepalive interval');
		}
	}

	start(): void {
		if (this.timer) return;
		this.touch();
		this.timer = setInterval(() => {
			if (Date.now() - this.lastOutputAt >= this.intervalMs) this.emit();
		}, this.intervalMs);
		this.timer.unref();
	}

	touch(): void {
		this.lastOutputAt = Date.now();
	}

	stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}
}
