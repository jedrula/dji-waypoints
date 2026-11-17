// Undo and redo over whole application states.
//
// A command pattern -- one object per action, each knowing how to reverse
// itself -- is the usual answer, and it is the wrong one here. Actions in this
// app are not independent: dropping a box re-proposes the altitude, the ring
// count and the pass mix all at once, and moving one slider discards heights
// pinned in the 3D view. Writing an inverse for each of those is writing the
// planner backwards, and any one of them getting it slightly wrong is an undo
// that lands somewhere you have never been.
//
// So the unit is a snapshot: the capture points and the control values.
// Together those are a few kilobytes and they determine everything else,
// because the plan is a pure function of them. Restoring one cannot drift,
// because nothing is being replayed.

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function createHistory({ snapshot, restore, limit = 40 }) {
  let present = snapshot();
  const past = [];
  const future = [];

  return {
    // Something happened that a person would expect cmd+Z to take back. Called
    // AFTER the change, because `present` is still the state before it.
    //
    // Returns false when nothing actually moved. That matters more than it
    // looks: a slider gets a change event when you click it without dragging,
    // and a stack full of entries that undo to the same place is a cmd+Z that
    // appears not to work.
    commit() {
      const now = snapshot();
      if (same(now, present)) return false;
      past.push(present);
      if (past.length > limit) past.shift();
      present = now;
      // A new action is a new branch; whatever was undone is not coming back.
      future.length = 0;
      return true;
    },

    // State changed, but not because of anything the person at this keyboard
    // did: startup settling, or the app refining their last action on its own
    // -- the survey's height for a point just tapped. Folded into the present
    // step, so it is undone WITH that action. As a step of its own it made
    // Undo after a tap appear to do nothing: it took back only the measured
    // height (Cybulskiego, 2026-11-17).
    amend() {
      present = snapshot();
    },

    undo() {
      if (!past.length) return false;
      future.push(present);
      present = past.pop();
      restore(present);
      return true;
    },

    redo() {
      if (!future.length) return false;
      past.push(present);
      present = future.pop();
      restore(present);
      return true;
    },

    depth: () => ({ past: past.length, future: future.length }),
  };
}
