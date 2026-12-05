// Topology helpers: parent/child relationships, root-port lookup and
// deterministic parent-before-child ordering for reinitialization plans.

export function buildTopology(devices) {
  const byId = new Map();
  const inputOrder = new Map();
  devices.forEach((device, index) => {
    if (!device || typeof device.id !== 'string' || device.id.length === 0) {
      throw new Error(`Each device needs a string id (got ${JSON.stringify(device)})`);
    }
    if (byId.has(device.id)) {
      throw new Error(`Duplicate device id: ${device.id}`);
    }
    inputOrder.set(device.id, index);
    byId.set(device.id, { ...device, children: [] });
  });

  for (const device of byId.values()) {
    if (device.parentId !== undefined && device.parentId !== null) {
      const parent = byId.get(device.parentId);
      if (!parent) {
        throw new Error(`Device ${device.id} references unknown parentId ${device.parentId}`);
      }
      if (device.parentId === device.id) {
        throw new Error(`Device ${device.id} cannot be its own parent`);
      }
      parent.children.push(device.id);
    }
  }

  return { byId, inputOrder };
}

export function ancestorChain(deviceId, topology) {
  const chain = [];
  let current = topology.byId.get(deviceId);
  const seen = new Set();
  while (current) {
    if (seen.has(current.id)) {
      throw new Error(`Topology cycle detected at ${current.id}`);
    }
    seen.add(current.id);
    chain.push(current.id);
    current = current.parentId ? topology.byId.get(current.parentId) : null;
  }
  return chain; // [device, parent, ..., root]
}

export function rootPortOf(deviceId, topology) {
  const chain = ancestorChain(deviceId, topology);
  for (const id of chain) {
    const device = topology.byId.get(id);
    if (device.type === 'root-port' || device.type === 'root_port') return id;
  }
  return chain[chain.length - 1] ?? null;
}

export function descendantIds(deviceId, topology) {
  const result = [];
  const stack = [...(topology.byId.get(deviceId)?.children ?? [])];
  while (stack.length > 0) {
    const id = stack.shift();
    result.push(id);
    stack.push(...(topology.byId.get(id)?.children ?? []));
  }
  return result;
}

// Returns ids sorted so that ancestors always precede descendants. Ties are
// broken by the original device order, keeping plans deterministic.
export function topoOrder(ids, topology) {
  const selected = new Set(ids);
  const depthOf = (id) => ancestorChain(id, topology).length - 1;
  return [...ids]
    .filter((id) => selected.has(id) && topology.byId.has(id))
    .sort((a, b) => {
      const depthDiff = depthOf(a) - depthOf(b);
      if (depthDiff !== 0) return depthDiff;
      return topology.inputOrder.get(a) - topology.inputOrder.get(b);
    });
}
