import { describe, it, expect, beforeEach } from 'vitest';
import { defaultAppearanceDocument, hydrateAppearanceDocument } from '../preferencesDocuments';
import { LOG_CHIP_COLOR_KEY } from '@/hooks/use-log-chip-color-mode';
import { SIDEBAR_MODE_KEY, currentSidebarMode } from '@/hooks/use-sidebar-layout';
import { ANATOMY_MODE_KEY, currentAnatomyMode } from '@/hooks/use-anatomy-layout';

describe('the default appearance document', () => {
  beforeEach(() => localStorage.clear());

  it('uses the Signature chart palette and per-service log chips', () => {
    const d = defaultAppearanceDocument();
    expect(d.chartStyle).toBe('signature');
    expect(d.logChipColorMode).toBe('per-service');
  });

  it('makes both panes resizable', () => {
    const d = defaultAppearanceDocument();
    expect(d.sidebarMode).toBe('resizable');
    expect(d.anatomyMode).toBe('resizable');
  });

  it('hydrates a document with no pane modes as resizable, replacing cached values', () => {
    localStorage.setItem(SIDEBAR_MODE_KEY, 'fixed');
    localStorage.setItem(ANATOMY_MODE_KEY, 'fixed');
    const document: Record<string, unknown> = { ...defaultAppearanceDocument() };
    delete document.sidebarMode;
    delete document.anatomyMode;

    hydrateAppearanceDocument(document);

    expect(currentSidebarMode()).toBe('resizable');
    expect(currentAnatomyMode()).toBe('resizable');
  });

  it('applies the log chip default when hydrated', () => {
    hydrateAppearanceDocument(defaultAppearanceDocument());
    expect(localStorage.getItem(LOG_CHIP_COLOR_KEY)).toBe('per-service');
  });
});
