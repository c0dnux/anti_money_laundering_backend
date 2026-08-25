/**
 * Serialization helpers that convert CognoDB query results into JSON-safe
 * structures.
 *
 * ENGINE NOTE: CognoDB does not materialize multi-hop Path values correctly
 * (a returned `path` only carries its final hop), so detection queries return
 * plain lists — node keys/routes, node maps and edge maps — which are
 * assembled into subgraphs here instead of relying on driver Path objects.
 */

const temporalToIso = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value === "object" && "year" in value && "month" in value && "day" in value) {
    const ms = Date.UTC(
      value.year,
      value.month - 1,
      value.day,
      value.hour ?? 0,
      value.minute ?? 0,
      value.second ?? 0,
      Math.floor((value.nanosecond ?? 0) / 1e6),
    );
    // CogODB DateTime structs carry no zone offset we can rely on; treat as UTC.
    return new Date(ms - (value.timeZoneOffsetSeconds ?? 0) * 1000).toISOString();
  }
  if (Array.isArray(value)) return value.map(temporalToIso);
  if (typeof value === "object") {
    const out = {};
    for (const [key, val] of Object.entries(value)) out[key] = temporalToIso(val);
    return out;
  }
  return value;
};

/** Stable graph-node key used to dedupe nodes across paths/results. */
const keyFromNodeData = (nodeData) => {
  const props = nodeData.props ?? {};
  const id = props.id ?? props.deviceId ?? props.number ?? props.ip ?? props.hash;
  return `${(nodeData.labels ?? ["?"]).join(":")}#${id}`;
};

/**
 * Build a Cytoscape-ready subgraph from parallel arrays returned by Cypher:
 * rawNodes  -> [{labels, props}] in traversal order
 * rawEdges  -> [{type, ...props}] where edge i links rawNodes[i] → rawNodes[i+1]
 */
const buildSubgraph = (rawNodes, rawEdges) => {
  const nodeKeys = [];
  const nodesById = new Map();

  rawNodes.forEach((raw, index) => {
    const key = keyFromNodeData(raw);
    nodeKeys.push(key);
    if (!nodesById.has(key)) {
      nodesById.set(key, {
        key,
        labels: raw.labels ?? [],
        properties: temporalToIso(raw.props ?? {}),
        order: index,
      });
    }
  });

  const edges = rawEdges.map((edge, index) => ({
    source: nodeKeys[index],
    target: nodeKeys[index + 1],
    type: edge.type ?? "RELATED",
    properties: temporalToIso(edge.props ?? { ...edge }),
  }));

  return {
    nodes: [...nodesById.values()],
    edges,
    route: nodeKeys,
  };
};

module.exports = { temporalToIso, keyFromNodeData, buildSubgraph };
