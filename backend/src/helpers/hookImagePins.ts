/**
 * Keep the `pre_start` hooks of a rollback on the version it restores.
 *
 * The recovery override gives each service its held image. A hook that names no
 * image takes that one too, but a hook that names the image of a service still
 * names the moving tag, which can hold any version by now, one the policy
 * blocked included.
 */
import { sameImageRef } from '../services/registry-api';

export interface RenderedProject {
  name?: string;
  services?: Record<string, { image?: string; pre_start?: Array<Record<string, unknown>> | null } | null>;
}

export const HOOK_IMAGES_UNREADABLE = 'Sencho could not read which images the pre_start hooks of this stack would run, '
  + 'so the rollback did not start. Nothing was changed.';

/** Whether a hook names an image other than the one its service runs. */
export function hasOwnHookImage(project: RenderedProject): boolean {
  return Object.values(project.services ?? {}).some((service) =>
    service?.pre_start?.some((hook) => typeof hook.image === 'string' && hook.image !== service.image));
}

/**
 * A compose layer that puts each hook naming the image of a service on the
 * image that service is restored to, or null when there is none. `declared` is
 * the project as its files say, `restored` the same one with the recovery
 * override. A hook that names an image no service was restored from keeps it.
 *
 * Compose appends hook lists when it merges files, so the whole list of the
 * service is replaced by its rendered form.
 */
export function hookImagePinLayer(declared: RenderedProject, restored: RenderedProject): string | null {
  const heldImages = Object.entries(restored.services ?? {}).flatMap(([name, service]) => {
    // Compose names an image it builds for a service that names none.
    const from = declared.services?.[name]?.image || `${declared.name ?? ''}-${name}`;
    return service?.image && service.image !== from ? [{ name, from, to: service.image }] : [];
  });
  const lines: string[] = [];
  for (const [name, service] of Object.entries(restored.services ?? {})) {
    let pinned = false;
    const hooks = (service?.pre_start ?? []).map((hook) => {
      const { image } = hook;
      if (typeof image !== 'string') return hook;
      const matches = heldImages.filter((held) => sameImageRef(held.from, image));
      const held = matches.find((match) => match.name === name) ?? matches[0];
      if (!held) return hook;
      pinned = true;
      return { ...hook, image: held.to };
    });
    // JSON is YAML, and the render already escaped every `$`.
    if (pinned) lines.push(`  ${JSON.stringify(name)}:`, `    pre_start: !override ${JSON.stringify(hooks)}`);
  }
  return lines.length > 0 ? `services:\n${lines.join('\n')}\n` : null;
}
