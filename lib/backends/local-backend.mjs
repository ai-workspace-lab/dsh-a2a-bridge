/**
 * Zero-network local fallback backend for `@ai-workspace-lab/dsh-a2a-bridge`.
 * Reports `provider: 'local'` and `mode: 'disabled' | 'degraded'` honestly
 * without making any external network requests.
 */

export class LocalBackend {
  /**
   * @param {object} [options]
   * @param {'disabled' | 'degraded'} [options.mode='disabled']
   * @param {string | null} [options.reason]
   */
  constructor(options = {}) {
    this.provider = 'local';
    this.url = null;
    this.mode = options.mode === 'degraded' ? 'degraded' : 'disabled';
    this.reason =
      options.reason ||
      (this.mode === 'disabled'
        ? 'External state backend disabled (local fallback active)'
        : 'External state backend unavailable (local fallback active)');
  }

  getStatusSnapshot() {
    return {
      provider: this.provider,
      mode: this.mode,
      url: null,
      reason: this.reason,
    };
  }

  async health() {
    return {
      ok: false,
      provider: this.provider,
      mode: this.mode,
      url: null,
      reason: this.reason,
    };
  }

  #unavailableResult() {
    return {
      ok: false,
      degraded: this.mode === 'degraded',
      disabled: this.mode === 'disabled',
      provider: this.provider,
      stateBackend: this.getStatusSnapshot(),
      error: this.reason,
    };
  }

  async ragQuery() {
    return this.#unavailableResult();
  }

  async ragGet() {
    return this.#unavailableResult();
  }

  async ragMultiGet() {
    return this.#unavailableResult();
  }

  async ragStatus() {
    return this.#unavailableResult();
  }

  async boardCall() {
    return this.#unavailableResult();
  }

  isCircuitOpen() {
    return false;
  }

  resetCircuit() {
    // No-op for local backend
  }
}
