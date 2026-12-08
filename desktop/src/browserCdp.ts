// Desktop CDP browser automation controller (PLAN.md §10):
//   - Attaches `webContents.debugger.attach('1.3')` on demand per operation and
//     ALWAYS detaches cleanly on completion, timeout, error, view teardown, or
//     user takeover (never left attached while idle).
//   - Operates ONLY on WebContentsViews owned/tracked by BrowserHost, enforcing
//     `safeWebUrl` (http(s) only, never Hub origins, never granting port forwards).
//   - Supported structured actions (via `./browser/cdpActions`): navigate, snapshot,
//     click, type, press_key (pressKey), scroll, wait_for_selector (waitForSelector),
//     screenshot.
//   - Immediate user takeover at ANY time: real user pointer/keyboard input on
//     a controlled view OR explicit `takeOver(viewId)` immediately aborts any
//     in-flight CDP op (`user_takeover`), detaches `webContents.debugger`,
//     locks out further agent automation on that view until `reauthorize(viewId)`,
//     and emits a takeover event.
import type { BrowserHostAutomationEvent, BrowserWebContentsLike } from './browserHost';
import { runCdpAction, type CdpActionContext } from './browser/cdpActions';
import {
  CDP_ACTIONS,
  CDP_ISOLATED_WORLD_NAME,
  CDP_PROTOCOL_VERSION,
  CdpOpError,
  DEFAULT_CDP_ACTION_TIMEOUT_MS,
  DEFAULT_CDP_WAIT_POLL_MS,
  DEFAULT_CDP_WAIT_TIMEOUT_MS,
  MAX_CDP_ACTION_TIMEOUT_MS,
  MAX_CDP_WAIT_TIMEOUT_MS,
  MAX_SCREENSHOT_BYTES,
  MAX_SCROLL_DELTA,
  MAX_SELECTOR_LEN,
  MAX_SNAPSHOT_TEXT_BYTES,
  MAX_TYPE_BYTES,
  normalizeCdpAction,
  TakeoverAbortError,
  USER_KEY_EVENTS,
  USER_POINTER_EVENTS,
  type ActiveCdpOp,
  type BrowserCdpControllerOptions,
  type BrowserCdpHostLike,
  type CdpActionInputName,
  type CdpActionName,
  type CdpActionResult,
  type CdpErrorCode,
  type CdpTakeoverEvent,
  type CdpTakeoverState,
  type CdpTakeoverStatusResult,
  type SyntheticInputKind,
  type TakeoverReason,
} from './browser/cdpTypes';
import { safeWebUrl } from './policy';

export {
  CDP_ACTIONS,
  CDP_ISOLATED_WORLD_NAME,
  CDP_PROTOCOL_VERSION,
  DEFAULT_CDP_ACTION_TIMEOUT_MS,
  DEFAULT_CDP_WAIT_POLL_MS,
  DEFAULT_CDP_WAIT_TIMEOUT_MS,
  MAX_CDP_ACTION_TIMEOUT_MS,
  MAX_CDP_WAIT_TIMEOUT_MS,
  MAX_SCREENSHOT_BYTES,
  MAX_SCROLL_DELTA,
  MAX_SELECTOR_LEN,
  MAX_SNAPSHOT_TEXT_BYTES,
  MAX_TYPE_BYTES,
  normalizeCdpAction,
  type BrowserCdpControllerOptions,
  type BrowserCdpHostLike,
  type CdpActionInputName,
  type CdpActionName,
  type CdpActionResult,
  type CdpErrorCode,
  type CdpTakeoverEvent,
  type CdpTakeoverState,
  type CdpTakeoverStatusResult,
  type TakeoverReason,
};

/** Manages on-demand CDP 1.3 automation and immediate user takeover across
 * BrowserHost-owned WebContentsViews. */
export class BrowserCdpController {
  private readonly now: () => number;
  private readonly defaultActionTimeoutMs: number;
  private readonly waitPollIntervalMs: number;
  private readonly activeOps = new Map<string, ActiveCdpOp>();
  /** Views currently unfreezing/starting an `act()` call (prevents concurrent race before `activeOps` is registered). */
  private readonly startingOps = new Set<string>();
  private readonly takenOver = new Map<string, CdpTakeoverState>();
  /** Views that have been operated by an agent (or explicitly re-authorized), so
   * subsequent real user pointer/keyboard input triggers immediate takeover. */
  private readonly agentControlledViews = new Set<string>();
  /** Last snapshot `ref -> selector` table per viewId (cleared on navigate/takeover/close). */
  private readonly snapshotRefs = new Map<string, Map<string, string>>();
  private readonly eventListeners = new Set<(ev: CdpTakeoverEvent) => void>();
  private readonly unsubHost: () => void;

  constructor(private readonly opts: BrowserCdpControllerOptions) {
    this.now = opts.now ?? Date.now;
    this.defaultActionTimeoutMs = Math.min(MAX_CDP_ACTION_TIMEOUT_MS, Math.max(200, opts.actionTimeoutMs ?? DEFAULT_CDP_ACTION_TIMEOUT_MS));
    this.waitPollIntervalMs = Math.max(5, opts.waitPollIntervalMs ?? DEFAULT_CDP_WAIT_POLL_MS);
    this.unsubHost = opts.host.onAutomationEvent((ev) => this.handleHostEvent(ev));
  }

  /** Subscribes to takeover, re-authorization, and view-close events. */
  onEvent(listener: (ev: CdpTakeoverEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitEvent(ev: CdpTakeoverEvent): void {
    for (const fn of [...this.eventListeners]) {
      try {
        fn(ev);
      } catch {
        // listener errors never disrupt takeover enforcement
      }
    }
  }

  private handleHostEvent(ev: BrowserHostAutomationEvent): void {
    if (ev.kind === 'view_destroyed') {
      this.startingOps.delete(ev.viewId);
      const active = this.activeOps.get(ev.viewId);
      if (active) {
        this.activeOps.delete(ev.viewId);
        active.abortController.abort(new CdpOpError('not_found', 'browser view was closed'));
        this.detachSafely(active.wc);
        this.opts.host.setAutomationActive?.(ev.viewId, false);
      }
      const hadState = this.takenOver.delete(ev.viewId) || this.agentControlledViews.delete(ev.viewId);
      this.snapshotRefs.delete(ev.viewId);
      if (hadState || active) {
        this.emitEvent({ kind: 'view_closed', viewId: ev.viewId, reason: 'destroyed', at: this.now() });
      }
      return;
    }

    if (ev.kind === 'devtools_opened') {
      if (this.activeOps.has(ev.viewId) || this.startingOps.has(ev.viewId) || this.agentControlledViews.has(ev.viewId)) {
        this.takeOver(ev.viewId, 'devtools');
      }
      return;
    }

    if (ev.kind === 'before_input') {
      if (!USER_KEY_EVENTS.has(ev.inputType)) return;
      const syntheticKind: SyntheticInputKind = ev.inputType === 'char' ? 'char' : 'keyDown';
      if (this.consumeExpectedSynthetic(ev.viewId, syntheticKind, ev.key)) return;
      if (this.activeOps.has(ev.viewId) || this.startingOps.has(ev.viewId) || this.agentControlledViews.has(ev.viewId)) {
        this.takeOver(ev.viewId, 'user_input');
      }
      return;
    }

    if (ev.kind === 'input_event') {
      if (!USER_POINTER_EVENTS.has(ev.inputType)) return;
      const syntheticKind =
        ev.inputType === 'mouseDown' || ev.inputType === 'mouseUp' || ev.inputType === 'mouseWheel'
          ? (ev.inputType as SyntheticInputKind)
          : undefined;
      if (syntheticKind && this.consumeExpectedSynthetic(ev.viewId, syntheticKind)) return;
      if (this.activeOps.has(ev.viewId) || this.startingOps.has(ev.viewId) || this.agentControlledViews.has(ev.viewId)) {
        this.takeOver(ev.viewId, 'user_input');
      }
    }
  }

  private expectSynthetic(op: ActiveCdpOp, kind: SyntheticInputKind, count = 1): void {
    op.expectedSynthetic.set(kind, (op.expectedSynthetic.get(kind) ?? 0) + count);
  }

  private clearSynthetic(op: ActiveCdpOp, kind: SyntheticInputKind): void {
    op.expectedSynthetic.delete(kind);
  }

  private consumeExpectedSynthetic(viewId: string, kind: SyntheticInputKind, key?: string): boolean {
    const op = this.activeOps.get(viewId);
    if (!op) return false;
    const remaining = op.expectedSynthetic.get(kind) ?? 0;
    if (remaining <= 0) return false;
    if (kind === 'keyDown' && op.expectedSyntheticKey !== undefined && key !== op.expectedSyntheticKey) {
      return false;
    }
    if (remaining === 1) op.expectedSynthetic.delete(kind);
    else op.expectedSynthetic.set(kind, remaining - 1);
    return true;
  }

  private detachSafely(wc: BrowserWebContentsLike | undefined): void {
    if (!wc) return;
    try {
      if (!wc.isDestroyed() && wc.debugger.isAttached()) {
        wc.debugger.detach();
      }
    } catch {
      // already detached or destroyed
    }
  }

  /** Immediately gives control of `viewId` to the user:
   *  1. Aborts any in-flight agent CDP operation (`error: 'user_takeover'`),
   *  2. Detaches `webContents.debugger` immediately,
   *  3. Locks out further agent automation on `viewId` until `reauthorize(viewId)`,
   *  4. Emits a `user_takeover` event. */
  takeOver(viewId: string, reason: TakeoverReason = 'explicit'): CdpTakeoverState {
    const at = this.now();
    const existing = this.takenOver.get(viewId);
    const state: CdpTakeoverState = existing ?? { viewId, takenOver: true, reason, takenOverAt: at };
    this.takenOver.set(viewId, state);
    this.snapshotRefs.delete(viewId);

    const active = this.activeOps.get(viewId);
    if (active) {
      this.activeOps.delete(viewId);
      active.abortController.abort(new TakeoverAbortError(viewId, reason));
      this.detachSafely(active.wc);
      this.opts.host.setAutomationActive?.(viewId, false);
    } else {
      const tracked = this.opts.host.getTrackedView(viewId);
      this.detachSafely(tracked?.webContents);
    }

    if (!existing || active) {
      this.emitEvent({ kind: 'user_takeover', viewId, reason, at });
    }
    return state;
  }

  /** Clears a user-takeover lockout after explicit user re-authorization. */
  reauthorize(viewId: string): CdpTakeoverStatusResult {
    const tracked = this.opts.host.getTrackedView(viewId);
    if (!tracked) {
      const lock = this.takenOver.get(viewId);
      return {
        status: 'unavailable',
        code: 'not_found',
        viewId,
        takenOver: Boolean(lock?.takenOver),
        ...(lock?.reason ? { reason: lock.reason } : {}),
        ...(lock?.takenOverAt !== undefined ? { takenOverAt: lock.takenOverAt } : {}),
      };
    }
    const wasLocked = this.takenOver.delete(viewId);
    if (wasLocked) {
      this.emitEvent({ kind: 'takeover_cleared', viewId, reason: 'reauthorized', at: this.now() });
    }
    return {
      status: 'ok',
      viewId,
      takenOver: false,
      ...(this.activeOps.get(viewId) ? { activeAction: this.activeOps.get(viewId)!.action } : {}),
    };
  }

  /** Returns the current takeover & active-automation status of `viewId`. */
  takeoverStatus(viewId: string): CdpTakeoverStatusResult {
    const tracked = this.opts.host.getTrackedView(viewId);
    const lock = this.takenOver.get(viewId);
    if (!tracked) {
      return {
        status: 'unavailable',
        code: 'not_found',
        viewId,
        takenOver: Boolean(lock?.takenOver),
        ...(lock?.reason ? { reason: lock.reason } : {}),
        ...(lock?.takenOverAt !== undefined ? { takenOverAt: lock.takenOverAt } : {}),
      };
    }
    return {
      status: 'ok',
      viewId,
      takenOver: Boolean(lock?.takenOver),
      ...(lock?.reason ? { reason: lock.reason } : {}),
      ...(lock?.takenOverAt !== undefined ? { takenOverAt: lock.takenOverAt } : {}),
      ...(this.activeOps.get(viewId) ? { activeAction: this.activeOps.get(viewId)!.action } : {}),
    };
  }

  /** Executes a single structured CDP automation action on a BrowserHost-tracked view. */
  async act(
    viewId: string,
    rawAction: CdpActionInputName | string,
    params: Record<string, unknown> = {},
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<CdpActionResult> {
    const action = normalizeCdpAction(rawAction);
    if (!action) {
      return {
        status: 'error',
        code: 'invalid_params',
        message: `unsupported CDP action: ${String(rawAction)}`,
        viewId,
        action: 'snapshot',
      };
    }
    if (!viewId || typeof viewId !== 'string') {
      return { status: 'error', code: 'not_found', message: 'invalid viewId', viewId: String(viewId ?? ''), action };
    }

    // Immediate lockout check BEFORE attaching debugger.
    const locked = this.takenOver.get(viewId);
    if (locked?.takenOver) {
      return {
        status: 'user_takeover',
        code: 'user_takeover',
        message: 'user took control of browser view; re-authorization required',
        viewId,
        action,
      };
    }

    // Pre-validate navigate URL BEFORE attaching debugger (http(s) only, never Hub origins, never grants forwards).
    if (action === 'navigate') {
      const targetUrl = typeof params.url === 'string' ? params.url : '';
      if (!safeWebUrl(targetUrl, this.opts.origin)) {
        return {
          status: 'error',
          code: 'invalid_url',
          message: 'navigate requires a safe external http(s) URL (Hub origins and non-http schemes are forbidden)',
          viewId,
          action,
        };
      }
    }

    const tracked = this.opts.host.getTrackedView(viewId);
    if (!tracked) {
      return {
        status: 'error',
        code: 'not_found',
        message: 'browser view is not tracked by BrowserHost',
        viewId,
        action,
      };
    }
    if (this.activeOps.has(viewId) || this.startingOps.has(viewId)) {
      return {
        status: 'error',
        code: 'view_busy',
        message: 'another CDP action is already running on this view',
        viewId,
        action,
      };
    }

    this.startingOps.add(viewId);
    let wc: BrowserWebContentsLike | undefined;
    let op: ActiveCdpOp;
    let opAbort: AbortController;
    let requestedTimeout: number;
    try {
      if (tracked.state === 'frozen') {
        try {
          await tracked.ensureUnfrozen();
        } catch (err) {
          return {
            status: 'error',
            code: 'action_failed',
            message: err instanceof Error ? err.message : 'failed to unfreeze browser view',
            viewId,
            action,
          };
        }
      }
      // Re-check busy, lockout, and live WebContents after potential async unfreeze.
      if (this.activeOps.has(viewId)) {
        return {
          status: 'error',
          code: 'view_busy',
          message: 'another CDP action is already running on this view',
          viewId,
          action,
        };
      }
      if (this.takenOver.get(viewId)?.takenOver) {
        return {
          status: 'user_takeover',
          code: 'user_takeover',
          message: 'user took control of browser view; re-authorization required',
          viewId,
          action,
        };
      }
      const fresh = this.opts.host.getTrackedView(viewId);
      wc = fresh?.webContents;
      if (!fresh || !wc || wc.isDestroyed()) {
        return {
          status: 'error',
          code: 'not_found',
          message: 'browser view has no live WebContents',
          viewId,
          action,
        };
      }

      // Refuse automation on any view currently showing an unsafe or Hub origin.
      const currentUrl = wc.getURL() || fresh.url;
      if (currentUrl && !safeWebUrl(currentUrl, this.opts.origin)) {
        return {
          status: 'error',
          code: 'invalid_url',
          message: 'refused automation on unsafe or Hub-origin view',
          viewId,
          action,
        };
      }

      requestedTimeout =
        action === 'wait_for_selector' && typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs)
          ? Math.min(MAX_CDP_WAIT_TIMEOUT_MS, Math.max(50, Math.round(params.timeoutMs)))
          : typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs)
            ? Math.min(MAX_CDP_ACTION_TIMEOUT_MS, Math.max(50, Math.round(opts.timeoutMs)))
            : this.defaultActionTimeoutMs;

      opAbort = new AbortController();
      op = {
        viewId,
        action,
        wc,
        abortController: opAbort,
        expectedSynthetic: new Map(),
      };
      this.activeOps.set(viewId, op);
      this.agentControlledViews.add(viewId);
      this.opts.host.setAutomationActive?.(viewId, true);
    } finally {
      this.startingOps.delete(viewId);
    }

    const onExternalAbort = () => {
      opAbort.abort(opts?.signal?.reason ?? new CdpOpError('action_failed', 'operation aborted'));
    };
    if (opts?.signal) {
      if (opts.signal.aborted) onExternalAbort();
      else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const onDebuggerDetach = (_ev: unknown, reason: string) => {
      if (this.activeOps.get(viewId) !== op) return;
      if (reason === 'replaced_with_devtools' || reason === 'canceled_by_user') {
        this.takeOver(viewId, reason === 'replaced_with_devtools' ? 'devtools' : 'user_input');
      } else {
        opAbort.abort(new CdpOpError('action_failed', `debugger detached: ${reason}`));
      }
    };
    wc.debugger.on?.('detach', onDebuggerDetach);

    // Keep the op timeout timer ref'd until finally clears it so a hung
    // operation always aborts instead of letting the event loop exit.
    const timer = setTimeout(() => {
      opAbort.abort(new CdpOpError('timeout', `CDP action '${action}' timed out after ${requestedTimeout}ms`));
    }, requestedTimeout);

    let attachedHere = false;
    try {
      if (opAbort.signal.aborted) throw opAbort.signal.reason;
      try {
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach(CDP_PROTOCOL_VERSION);
          attachedHere = true;
        }
      } catch (e) {
        throw new CdpOpError('debugger_attach_failed', `failed to attach CDP debugger: ${(e as Error).message}`);
      }

      const data = await runCdpAction(this.actionContext(), op, action, params, requestedTimeout);
      if (opAbort.signal.aborted) throw opAbort.signal.reason;
      return { status: 'ok', viewId, action, data };
    } catch (err) {
      if (err instanceof TakeoverAbortError || this.takenOver.get(viewId)?.takenOver) {
        return {
          status: 'user_takeover',
          code: 'user_takeover',
          message: err instanceof Error ? err.message : 'user took control of browser view',
          viewId,
          action,
        };
      }
      if (err instanceof CdpOpError) {
        return { status: 'error', code: err.code, message: err.message, viewId, action };
      }
      return {
        status: 'error',
        code: 'action_failed',
        message: err instanceof Error ? err.message : String(err),
        viewId,
        action,
      };
    } finally {
      clearTimeout(timer);
      if (opts?.signal) opts.signal.removeEventListener('abort', onExternalAbort);
      wc.debugger.off?.('detach', onDebuggerDetach);
      if (this.activeOps.get(viewId) === op) {
        this.activeOps.delete(viewId);
      }
      this.opts.host.setAutomationActive?.(viewId, false);
      // ALWAYS detach on completion/error/timeout/takeover so debugger is never left attached while idle.
      if (attachedHere || wc.debugger.isAttached()) {
        this.detachSafely(wc);
      }
    }
  }

  /** Aborts all active operations, detaches debuggers, and unsubscribes from BrowserHost. */
  dispose(): void {
    this.unsubHost();
    for (const [viewId, op] of [...this.activeOps.entries()]) {
      this.activeOps.delete(viewId);
      op.abortController.abort(new CdpOpError('unavailable', 'desktop browser controller disposed'));
      this.detachSafely(op.wc);
      this.opts.host.setAutomationActive?.(viewId, false);
    }
    this.startingOps.clear();
    this.takenOver.clear();
    this.agentControlledViews.clear();
    this.snapshotRefs.clear();
    this.eventListeners.clear();
  }

  private actionContext(): CdpActionContext {
    return {
      origin: this.opts.origin,
      now: this.now,
      waitPollIntervalMs: this.waitPollIntervalMs,
      snapshotRefs: this.snapshotRefs,
      sendCdp: (op, method, params) => this.sendCdp(op, method, params),
      evalIsolated: (op, expr) => this.evalIsolated(op, expr),
      expectSynthetic: (op, kind, count) => this.expectSynthetic(op, kind, count),
      clearSynthetic: (op, kind) => this.clearSynthetic(op, kind),
    };
  }

  private async sendCdp<T = Record<string, unknown>>(op: ActiveCdpOp, method: string, params?: Record<string, unknown>): Promise<T> {
    if (op.abortController.signal.aborted) throw op.abortController.signal.reason;
    if (op.wc.isDestroyed()) throw new CdpOpError('not_found', 'browser view destroyed');
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(op.abortController.signal.reason ?? new Error('aborted'));
      if (op.abortController.signal.aborted) {
        onAbort();
        return;
      }
      op.abortController.signal.addEventListener('abort', onAbort, { once: true });
      op.wc.debugger.sendCommand(method, params).then(
        (res) => {
          op.abortController.signal.removeEventListener('abort', onAbort);
          if (op.abortController.signal.aborted) {
            reject(op.abortController.signal.reason);
            return;
          }
          resolve((res ?? {}) as T);
        },
        (err) => {
          op.abortController.signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  private async ensureIsolatedContext(op: ActiveCdpOp): Promise<number> {
    if (op.isolatedContextId !== undefined) return op.isolatedContextId;
    const tree = await this.sendCdp<{ frameTree?: { frame?: { id?: string } } }>(op, 'Page.getFrameTree');
    const frameId = tree.frameTree?.frame?.id;
    if (!frameId) throw new CdpOpError('action_failed', 'unable to resolve main frame id');
    op.frameId = frameId;
    const world = await this.sendCdp<{ executionContextId?: number }>(op, 'Page.createIsolatedWorld', {
      frameId,
      worldName: CDP_ISOLATED_WORLD_NAME,
      grantUniveralAccess: false,
    });
    if (typeof world.executionContextId !== 'number') {
      throw new CdpOpError('action_failed', 'failed to create isolated execution world');
    }
    op.isolatedContextId = world.executionContextId;
    return world.executionContextId;
  }

  private async evalIsolated<T>(op: ActiveCdpOp, expression: string): Promise<T> {
    const contextId = await this.ensureIsolatedContext(op);
    const res = await this.sendCdp<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>(op, 'Runtime.evaluate', {
      contextId,
      expression,
      returnByValue: true,
      awaitPromise: false,
      userGesture: false,
    });
    if (res.exceptionDetails) {
      throw new CdpOpError('action_failed', res.exceptionDetails.text || 'isolated script evaluation failed');
    }
    return res.result?.value as T;
  }
}
