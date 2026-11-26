// Lab server power control on the teacher page: a status chip in the top bar,
// with a Power on / Power off button once the teacher is logged in. The
// teacher password is checked by the Worker, so login works while the VM is
// off.

import { api, ApiError } from './api.js';

const FAST_POLL_MS = 5000;
const SLOW_POLL_MS = 60000;

const LABELS = {
  ready: 'Lab server on',
  starting: 'Lab server starting…',
  stopping: 'Lab server shutting down…',
  off: 'Lab server off',
  unknown: 'Lab server status unknown',
};

export function createPowerControl({ onReady, onSessionEnded }) {
  const $ = (id) => document.getElementById(id);
  const chip = $('power');
  const label = $('power-label');
  const button = $('power-button');

  let status = null;
  let loggedIn = false;
  let timer = null;
  let busy = false;
  let error = '';
  let errorTimer = null;
  // Bumped by every status request; a response that is no longer the latest
  // is dropped, so a slow poll cannot undo a Power on / Power off result.
  let statusSeq = 0;

  function state() {
    return status?.configured ? status.state : null;
  }

  function render() {
    const current = state();
    chip.hidden = current === null;
    if (current === null) return;
    chip.dataset.state = current;
    label.textContent = error || LABELS[current] || LABELS.unknown;
    chip.title = status.vm ? `VM status in Google Cloud: ${status.vm}` : '';
    button.hidden = !loggedIn || current === 'unknown';
    button.disabled = busy || current === 'starting' || current === 'stopping';
    button.textContent = current === 'ready' ? 'Power off' : current === 'off' ? 'Power on' : 'Please wait';
    button.className = current === 'ready' ? 'danger small-button' : 'primary small-button';
  }

  function schedule() {
    clearTimeout(timer);
    if (!status?.configured) return;
    const current = state();
    const delay = current === 'starting' || current === 'stopping' ? FAST_POLL_MS : SLOW_POLL_MS;
    timer = setTimeout(refresh, delay);
  }

  function apply(next) {
    const wasReady = state() === 'ready';
    const hadStatus = status !== null;
    status = next;
    error = '';
    render();
    schedule();
    if (hadStatus && !wasReady && state() === 'ready') onReady();
  }

  async function refresh() {
    const seq = ++statusSeq;
    try {
      const next = await api('/api/power/status');
      if (seq === statusSeq) apply(next);
      else schedule();
    } catch (failure) {
      console.error('Could not read the lab server status', failure);
      if (seq === statusSeq && status?.configured) {
        error = 'Lab server status unavailable';
        render();
      }
      schedule();
    }
  }

  async function powerOn() {
    if (busy) return;
    busy = true;
    render();
    try {
      const seq = ++statusSeq;
      const next = await api('/api/teacher/power/start', { method: 'POST', body: {} });
      if (seq === statusSeq) apply(next);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) {
        onSessionEnded();
        return;
      }
      showError(failure);
    } finally {
      busy = false;
      render();
    }
  }

  async function powerOff() {
    if (!window.confirm('Power off the lab server? Students cannot use the console until you power it on again.')) return;
    busy = true;
    render();
    try {
      try {
        const seq = ++statusSeq;
        const next = await api('/api/teacher/power/stop', { method: 'POST', body: {} });
        if (seq === statusSeq) apply(next);
      } catch (failure) {
        if (!(failure instanceof ApiError && failure.code === 'practical_running')) throw failure;
        if (!window.confirm('A practical is still running. Power off anyway? Students lose access straight away.')) return;
        const seq = ++statusSeq;
        const next = await api('/api/teacher/power/stop', { method: 'POST', body: { force: true } });
        if (seq === statusSeq) apply(next);
      }
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) {
        onSessionEnded();
        return;
      }
      showError(failure);
    } finally {
      busy = false;
      render();
    }
  }

  function showError(failure) {
    error = failure.message;
    render();
    window.clearTimeout(errorTimer);
    errorTimer = window.setTimeout(() => {
      error = '';
      render();
    }, 8000);
  }

  button.addEventListener('click', () => {
    if (state() === 'ready') powerOff();
    else powerOn();
  });

  return {
    refresh,
    setLoggedIn(value) {
      loggedIn = value;
      render();
    },
    /** A message for actions that need the VM, or null when it is ready or power control is not set up. */
    notReadyMessage() {
      const current = state();
      if (current === null || current === 'ready') return null;
      if (current === 'starting') return 'The lab server is still starting. Wait until the top of the page shows "Lab server on", then try again.';
      return 'The lab server is switched off. Press Power on at the top of the page and wait until it shows "Lab server on" before starting the practical.';
    },
  };
}
