import { describe, expect, it } from 'vitest';
import { classifyManagedImageCandidate } from '../helpers/managedImageAttribution';

describe('classifyManagedImageCandidate', () => {
  const empty = {
    unmanagedImageIds: new Set<string>(),
    resolveStack: () => null as string | null,
  };

  it('rejects a present foreign project label before becomesFree', () => {
    const result = classifyManagedImageCandidate({
      ...empty,
      imageId: 'img1',
      labels: { 'com.docker.compose.project': 'other' },
      becomesFree: true,
    });
    expect(result).toEqual({ eligible: false });
  });

  it('accepts becomesFree when no foreign project label applies', () => {
    const result = classifyManagedImageCandidate({
      ...empty,
      imageId: 'img1',
      labels: undefined,
      becomesFree: true,
    });
    expect(result).toEqual({ eligible: true, reason: 'becomes-free' });
  });

  it('rejects a free image that only shares a repository name with a stack', () => {
    const result = classifyManagedImageCandidate({
      ...empty,
      imageId: 'img-free',
      labels: undefined,
      becomesFree: false,
    });
    expect(result).toEqual({ eligible: false });
  });

  it('accepts a free image whose own project label resolves to the stack', () => {
    const result = classifyManagedImageCandidate({
      ...empty,
      imageId: 'img-labeled',
      labels: { 'com.docker.compose.project': 'my-stack' },
      becomesFree: false,
      resolveStack: () => 'my-stack',
    });
    expect(result).toEqual({ eligible: true, reason: 'label', stackName: 'my-stack' });
  });

  it('rejects an image referenced by a container outside the requested stacks', () => {
    const result = classifyManagedImageCandidate({
      imageId: 'img-unmanaged',
      labels: undefined,
      becomesFree: true,
      unmanagedImageIds: new Set(['img-unmanaged']),
      resolveStack: () => null,
    });
    expect(result).toEqual({ eligible: false });
  });
});
