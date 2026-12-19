import { parseQuantity, type RawPod, type RawPodUsage } from "../tools/k8s.ts";

/**
 * Pods that use nearly all of a container's CPU or memory limit (Task 10e). The slow-request
 * diagnosis asks for this: a pod at its limit is throttled or about to be killed. Plain code over what
 * the cluster reader returned: the pods' limits and the metrics API's usage.
 */

/** A container at or over this share of its limit is under pressure. */
export const PRESSURE_PERCENT = 85;

export interface PodPressure {
  readonly cluster: string;
  /** The host the pod serves, from the deploy target's URL. */
  readonly serves: string;
  readonly pod: string;
  readonly container: string;
  readonly resource: "cpu" | "memory";
  readonly percent: number;
}

export interface ServingPods {
  readonly cluster: string;
  readonly serves: string;
  readonly namespace: string;
  /** The Deployment's name: its pods are named `<deployment>-<hash>-<id>`. */
  readonly deployment: string;
}

/** The containers of the serving pods that are at or over `PRESSURE_PERCENT` of a limit. A container with no limit or no usage is skipped. */
export function podPressure(serving: ServingPods, pods: readonly RawPod[], usage: readonly RawPodUsage[]): PodPressure[] {
  const found: PodPressure[] = [];
  for (const pod of pods) {
    const name = pod.metadata?.name;
    if (name === undefined || pod.metadata?.namespace !== serving.namespace || !name.startsWith(`${serving.deployment}-`)) {
      continue;
    }
    const used = usage.find((entry) => entry.namespace === serving.namespace && entry.name === name);
    for (const container of pod.spec?.containers ?? []) {
      const now = used?.containers.find((entry) => entry.name === container.name);
      const cpuLimit = parseQuantity(container.limits?.cpu);
      const memoryLimit = parseQuantity(container.limits?.memory);
      const measured: [PodPressure["resource"], number | undefined, number | undefined][] = [
        ["cpu", now?.cpuMillis, cpuLimit === undefined ? undefined : cpuLimit * 1000],
        ["memory", now?.memoryBytes, memoryLimit],
      ];
      for (const [resource, value, limit] of measured) {
        if (container.name === undefined || value === undefined || limit === undefined || limit <= 0) {
          continue;
        }
        const percent = Math.round((value / limit) * 100);
        if (percent >= PRESSURE_PERCENT) {
          found.push({ cluster: serving.cluster, serves: serving.serves, pod: name, container: container.name, resource, percent });
        }
      }
    }
  }
  return found;
}
