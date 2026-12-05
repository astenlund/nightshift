const runs = new Map();
const seen = new Map();

function createRun(id, owner) {
  if (runs.has(id)) throw new Error(`run ${id} already exists`);
  runs.set(id, { id, owner, state: 'open' });
  return { ...runs.get(id) };
}

function adopt(id, newOwner) {
  const run = runs.get(id);
  run.owner = newOwner;
  return { ...run };
}

function update(request) {
  const run = runs.get(request.runId);
  const currentOwner = run.owner;

  const { id, owner, state } = request;
  if (!seen.has(id)) {
    if (currentOwner !== owner) throw new Error('not the owner');
    run.state = state;
    seen.set(id, { owner, state });
    return { state: run.state };
  }

  const recorded = seen.get(id);
  run.owner = recorded.owner;
  run.state = recorded.state;
  return { state: run.state, replayed: true };
}

module.exports = { adopt, createRun, update };
