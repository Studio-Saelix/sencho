/**
 * What fetches the images of a deploy. `up` does it all (`plainUp`) when the
 * gate evaluated no registry image and nothing keeps `up` from pulling. It also
 * fetches what is left (`upPulls`) beside a hook whose image `compose pull`
 * cannot pull. The plan and the deploy both ask here, so an image is judged by
 * the pulls that happen.
 */
export function deployPulls(registryCandidates: number, noPullOnUp: boolean, unpullableHook: boolean): { plainUp: boolean; upPulls: boolean } {
    const plainUp = registryCandidates === 0 && !noPullOnUp;
    return { plainUp, upPulls: plainUp || (!noPullOnUp && unpullableHook) };
}
