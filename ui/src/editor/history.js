function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export class HistoryManager {
  constructor(maxSteps = 120) {
    this.maxSteps = Math.max(10, maxSteps);
    this.past = [];
    this.future = [];
    this.activeTx = null;
  }

  canUndo() {
    return this.past.length > 0;
  }

  canRedo() {
    return this.future.length > 0;
  }

  clear() {
    this.past = [];
    this.future = [];
    this.activeTx = null;
  }

  record(prevState, label = "Edit") {
    this.past.push({ state: deepClone(prevState), label });
    if (this.past.length > this.maxSteps) {
      this.past.shift();
    }
    this.future = [];
  }

  beginTransaction(baseState, label = "Drag") {
    if (!this.activeTx) {
      this.activeTx = {
        baseState: deepClone(baseState),
        label,
      };
    }
  }

  commitTransaction(finalState) {
    if (!this.activeTx) return false;
    const prevStr = JSON.stringify(this.activeTx.baseState);
    const nextStr = JSON.stringify(finalState);
    const label = this.activeTx.label;
    const base = this.activeTx.baseState;
    this.activeTx = null;

    if (prevStr === nextStr) return false;
    this.past.push({ state: base, label });
    if (this.past.length > this.maxSteps) {
      this.past.shift();
    }
    this.future = [];
    return true;
  }

  abortTransaction() {
    const prev = this.activeTx ? deepClone(this.activeTx.baseState) : null;
    this.activeTx = null;
    return prev;
  }

  undo(currentState) {
    if (!this.past.length) return null;
    const entry = this.past.pop();
    this.future.push({ state: deepClone(currentState), label: entry.label });
    return { state: deepClone(entry.state), label: entry.label };
  }

  redo(currentState) {
    if (!this.future.length) return null;
    const entry = this.future.pop();
    this.past.push({ state: deepClone(currentState), label: entry.label });
    return { state: deepClone(entry.state), label: entry.label };
  }
}
