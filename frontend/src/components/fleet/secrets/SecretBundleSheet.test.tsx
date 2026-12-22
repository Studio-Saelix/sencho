/**
 * SecretBundleSheet: masked-by-default editing, explicit per-value reveal with
 * an expiry, and per-key writes that never send the whole bundle back.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SecretDetail, SecretImportPreview } from '@/lib/secretsApi';

vi.mock('@/lib/secretsApi', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/secretsApi')>();
    return {
        ...actual,
        getSecret: vi.fn(),
        createSecret: vi.fn(),
        patchSecret: vi.fn(),
        replaceSecret: vi.fn(),
        listSecretVersions: vi.fn(),
        revealValue: vi.fn(),
        previewImport: vi.fn(),
        applyImport: vi.fn(),
    };
});

vi.mock('@/components/ui/toast-store', () => ({
    toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));

vi.mock('@/context/NodeContext', () => ({
    useNodes: () => ({ nodes: [{ id: 1, name: 'central', type: 'local' }] }),
}));

import { applyImport, getSecret, patchSecret, previewImport, replaceSecret, revealValue } from '@/lib/secretsApi';
import { toast } from '@/components/ui/toast-store';
import { SecretBundleSheet } from './SecretBundleSheet';

const MASK = '••••••••';

function detail(overrides: Partial<SecretDetail> = {}): SecretDetail {
    return {
        id: 7,
        name: 'db-creds',
        description: 'db and api',
        currentVersion: 3,
        keyCount: 2,
        createdAt: 0,
        createdBy: 'admin',
        updatedAt: 0,
        masked: true,
        keys: [
            { key: 'API_KEY', masked: MASK },
            { key: 'DB_PASSWORD', masked: MASK },
        ],
        ...overrides,
    };
}

const summary = {
    id: 7, name: 'db-creds', description: 'db and api', currentVersion: 3,
    keyCount: 2, createdAt: 0, createdBy: 'admin', updatedAt: 0,
};

function renderSheet(onSaved = vi.fn()) {
    return render(
        <SecretBundleSheet open onOpenChange={vi.fn()} secret={summary} onSaved={onSaved} />,
    );
}

beforeEach(() => {
    vi.mocked(getSecret).mockResolvedValue(detail());
    vi.mocked(patchSecret).mockResolvedValue({ version: 4 });
    vi.mocked(replaceSecret).mockResolvedValue({ version: 4 });
    vi.mocked(revealValue).mockResolvedValue({
        key: 'DB_PASSWORD', version: 3, value: 'hunter2', expiresAt: Date.now() + 30_000,
    });
});

afterEach(() => {
    vi.clearAllMocks();
});

describe('SecretBundleSheet masked editing', () => {
    it('renders key names with masked placeholders and no value', async () => {
        renderSheet();
        expect(await screen.findByDisplayValue('API_KEY')).toBeInTheDocument();
        expect(screen.getByDisplayValue('DB_PASSWORD')).toBeInTheDocument();

        const apiValue = screen.getByLabelText('Value for API_KEY') as HTMLInputElement;
        expect(apiValue.value).toBe('');
        expect(apiValue.placeholder).toBe(MASK);

        expect(document.body.textContent).not.toContain('hunter2');
        expect(vi.mocked(getSecret)).toHaveBeenCalledWith(7);
    });

    it('reveals one value, shows its window, then re-masks', async () => {
        vi.mocked(revealValue).mockResolvedValue({
            key: 'DB_PASSWORD', version: 3, value: 'hunter2', expiresAt: Date.now() + 1_200,
        });
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        const revealButtons = screen.getAllByLabelText(/^Reveal value: /);
        await userEvent.click(revealButtons[1]);

        const input = screen.getByLabelText('Value for DB_PASSWORD') as HTMLInputElement;
        await waitFor(() => expect(input.value).toBe('hunter2'));
        expect(vi.mocked(revealValue)).toHaveBeenCalledWith(7, 'DB_PASSWORD', 3);
        expect(screen.getByText(/hides in/i)).toBeInTheDocument();

        await waitFor(() => expect(input.value).toBe(''), { timeout: 4000 });
        expect(screen.queryByText(/hides in/i)).not.toBeInTheDocument();
        expect(document.body.textContent).not.toContain('hunter2');
    });

    it('saves one typed value as a per-key operation, not a whole map', async () => {
        const onSaved = vi.fn();
        renderSheet(onSaved);
        await screen.findByDisplayValue('API_KEY');

        const apiValue = screen.getByLabelText('Value for API_KEY');
        await userEvent.type(apiValue, 'rotated-key');
        await userEvent.click(screen.getByRole('button', { name: /^save$/i }));

        await waitFor(() => expect(vi.mocked(patchSecret)).toHaveBeenCalled());
        expect(vi.mocked(patchSecret).mock.calls[0][0]).toBe(7);
        const payload = vi.mocked(patchSecret).mock.calls[0][1];
        expect(payload.expectedVersion).toBe(3);
        expect(payload.ops).toEqual([{ op: 'set', key: 'API_KEY', value: 'rotated-key' }]);
        expect(payload).not.toHaveProperty('kv');
        await waitFor(() => expect(onSaved).toHaveBeenCalled());
    });

    it('renames a key without revealing its value', async () => {
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        const keyInput = screen.getByDisplayValue('DB_PASSWORD');
        await userEvent.clear(keyInput);
        await userEvent.type(keyInput, 'DATABASE_PASSWORD');
        await userEvent.click(screen.getByRole('button', { name: /^save$/i }));

        await waitFor(() => expect(vi.mocked(patchSecret)).toHaveBeenCalled());
        expect(vi.mocked(patchSecret).mock.calls[0][1].ops).toEqual([
            { op: 'rename', from: 'DB_PASSWORD', to: 'DATABASE_PASSWORD' },
        ]);
    });

    it('removes a key only after an explicit mark, and can undo it', async () => {
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        await userEvent.click(screen.getAllByLabelText(/^Remove key: /)[0]);
        expect(screen.getByLabelText(/^Keep key: /)).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: /^save$/i }));

        await waitFor(() => expect(vi.mocked(patchSecret)).toHaveBeenCalled());
        expect(vi.mocked(patchSecret).mock.calls[0][1].ops).toEqual([{ op: 'remove', key: 'API_KEY' }]);

        vi.mocked(patchSecret).mockClear();
        await userEvent.click(screen.getByLabelText(/^Keep key: /));
        expect(screen.getByRole('button', { name: /^save$/i })).toBeDisabled();
        expect(vi.mocked(patchSecret)).not.toHaveBeenCalled();
    });

    it('reloads the bundle when the server reports a stale version', async () => {
        vi.mocked(patchSecret).mockRejectedValue(Object.assign(new Error('This bundle changed since you opened it.'), { status: 409 }));
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        await userEvent.type(screen.getByLabelText('Value for API_KEY'), 'late-edit');
        await userEvent.click(screen.getByRole('button', { name: /^save$/i }));

        await waitFor(() => expect(vi.mocked(getSecret)).toHaveBeenCalledTimes(2));
        expect(vi.mocked(toast.error)).toHaveBeenCalledWith(expect.stringMatching(/reloading/i));
    });

    it('lets a legacy prototype key be removed', async () => {
        vi.mocked(getSecret).mockResolvedValue(detail({
            keys: [
                { key: '__proto__', masked: MASK },
                { key: 'API_KEY', masked: MASK },
            ],
        }));
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        await userEvent.click(screen.getAllByLabelText(/^Remove key: /)[0]);
        await userEvent.click(screen.getByRole('button', { name: /^save$/i }));
        await waitFor(() => expect(vi.mocked(patchSecret)).toHaveBeenCalledWith(7, expect.objectContaining({
            ops: [{ op: 'remove', key: '__proto__' }],
        })));
    });

    it('saves a sibling edit while a legacy prototype key stays untouched', async () => {
        vi.mocked(getSecret).mockResolvedValue(detail({
            keys: [
                { key: '__proto__', masked: MASK },
                { key: 'API_KEY', masked: MASK },
            ],
        }));
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        await userEvent.type(screen.getByLabelText('Value for API_KEY'), 'rotated');
        const save = screen.getByRole('button', { name: /^save$/i });
        expect(save).toBeEnabled();
        await userEvent.click(save);
        await waitFor(() => expect(vi.mocked(patchSecret)).toHaveBeenCalledWith(7, expect.objectContaining({
            ops: [{ op: 'set', key: 'API_KEY', value: 'rotated' }],
        })));
    });

    it('refuses to introduce a prototype key in the editor', async () => {
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        await userEvent.click(screen.getByRole('button', { name: /add key/i }));
        const keyInputs = screen.getAllByPlaceholderText('KEY_NAME');
        await userEvent.type(keyInputs[keyInputs.length - 1], '__proto__');
        await userEvent.type(screen.getByLabelText('Value'), 'value');
        expect(screen.getByText('Reserved key: __proto__')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /^save$/i })).toBeDisabled();
    });
});

describe('SecretBundleSheet reveal and import guards', () => {
    it('does not erase a stored value when a typed replacement is cleared', async () => {
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        const apiValue = screen.getByLabelText('Value for API_KEY');
        await userEvent.type(apiValue, 'typed');
        expect(screen.getByRole('button', { name: /^save$/i })).toBeEnabled();
        await userEvent.clear(apiValue);
        expect(screen.getByRole('button', { name: /^save$/i })).toBeDisabled();
        expect(vi.mocked(patchSecret)).not.toHaveBeenCalled();
    });

    it('does not offer a reveal that would clobber an unsaved value', async () => {
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        await userEvent.type(screen.getByLabelText('Value for API_KEY'), 'typed');
        const revealButtons = screen.getAllByLabelText(/^Reveal value: /);
        expect(revealButtons[0]).toBeDisabled();
        expect(revealButtons[1]).toBeEnabled();
    });

    it('reveals the stored key after an unsaved rename', async () => {
        renderSheet();
        const keyInput = await screen.findByDisplayValue('DB_PASSWORD');
        await userEvent.clear(keyInput);
        await userEvent.type(keyInput, 'DATABASE_PASSWORD');

        await userEvent.click(screen.getAllByLabelText(/^Reveal value: /)[1]);
        await waitFor(() => expect(vi.mocked(revealValue)).toHaveBeenCalledWith(7, 'DB_PASSWORD', 3));
    });

    it('keeps only one value revealed at a time', async () => {
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        await userEvent.click(screen.getAllByLabelText(/^Reveal value: /)[1]);
        const dbValue = screen.getByLabelText('Value for DB_PASSWORD') as HTMLInputElement;
        await waitFor(() => expect(dbValue.value).toBe('hunter2'));

        vi.mocked(revealValue).mockResolvedValue({
            key: 'API_KEY', version: 3, value: 'sk-live', expiresAt: Date.now() + 30_000,
        });
        await userEvent.click(screen.getAllByLabelText(/^Reveal value: /)[0]);

        const apiValue = screen.getByLabelText('Value for API_KEY') as HTMLInputElement;
        await waitFor(() => expect(apiValue.value).toBe('sk-live'));
        expect(dbValue.value).toBe('');
        expect(document.body.textContent).not.toContain('hunter2');
    });

    it('previews an import with key names only and applies the previewed source', async () => {
        vi.mocked(previewImport).mockResolvedValue({
            added: 1,
            changed: 1,
            unchanged: 0,
            keys: [{ key: 'API_KEY', status: 'changed' }, { key: 'NEW_KEY', status: 'added' }],
            fingerprint: 'f'.repeat(64),
        });
        vi.mocked(applyImport).mockResolvedValue({ version: 4, added: 1, changed: 1, unchanged: 0 });
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        await userEvent.click(screen.getByRole('button', { name: /import from stack/i }));
        await userEvent.selectOptions(screen.getByLabelText('Node'), '1');
        await userEvent.type(screen.getByLabelText('Stack name'), 'visualstack');
        await userEvent.click(screen.getByRole('button', { name: /preview import/i }));

        expect(await screen.findByText(/\+1 added · ~1 changed · 0 unchanged/)).toBeInTheDocument();
        expect(screen.getByText('NEW_KEY')).toBeInTheDocument();
        expect(document.body.textContent).not.toContain('hunter2');

        await userEvent.click(screen.getByRole('button', { name: /import & save/i }));
        await waitFor(() => expect(vi.mocked(applyImport)).toHaveBeenCalled());
        expect(vi.mocked(applyImport).mock.calls[0][1]).toEqual({
            nodeId: 1,
            stackName: 'visualstack',
            envFileBasename: '.env',
            expectedVersion: 3,
            expectedFingerprint: 'f'.repeat(64),
            note: undefined,
        });
    });

    it('refuses an import while key edits are unsaved', async () => {
        renderSheet();
        await screen.findByDisplayValue('API_KEY');
        await userEvent.type(screen.getByLabelText('Value for API_KEY'), 'typed');

        await userEvent.click(screen.getByRole('button', { name: /import from stack/i }));
        await userEvent.selectOptions(screen.getByLabelText('Node'), '1');
        await userEvent.type(screen.getByLabelText('Stack name'), 'visualstack');
        await userEvent.click(screen.getByRole('button', { name: /preview import/i }));

        expect(vi.mocked(previewImport)).not.toHaveBeenCalled();
        expect(vi.mocked(toast.error)).toHaveBeenCalledWith(expect.stringMatching(/save or discard/i));
    });

    it('reloads and clears the preview when the import hits a stale version', async () => {
        vi.mocked(previewImport).mockResolvedValue({
            added: 1, changed: 0, unchanged: 0, keys: [{ key: 'NEW_KEY', status: 'added' }], fingerprint: 'f'.repeat(64),
        });
        vi.mocked(applyImport).mockRejectedValue(Object.assign(new Error('This bundle changed since you opened it.'), { status: 409 }));
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        await userEvent.click(screen.getByRole('button', { name: /import from stack/i }));
        await userEvent.selectOptions(screen.getByLabelText('Node'), '1');
        await userEvent.type(screen.getByLabelText('Stack name'), 'visualstack');
        await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
        await screen.findByText('NEW_KEY');
        await userEvent.click(screen.getByRole('button', { name: /import & save/i }));

        await waitFor(() => expect(vi.mocked(getSecret)).toHaveBeenCalledTimes(2));
        expect(vi.mocked(toast.error)).toHaveBeenCalledWith(expect.stringMatching(/reloading/i));
        await waitFor(() => expect(screen.queryByText('NEW_KEY')).not.toBeInTheDocument());
    });
});

describe('SecretBundleSheet bundle switching', () => {
    const secondSummary = { ...summary, id: 8, name: 'other-bundle', currentVersion: 1, keyCount: 1 };

    it('drops a conflict reload that lands after the sheet switched bundles', async () => {
        vi.mocked(patchSecret).mockRejectedValue(Object.assign(new Error('stale'), { status: 409 }));
        let resolveReload!: (value: SecretDetail) => void;
        let call = 0;
        vi.mocked(getSecret).mockImplementation(async (id: number) => {
            call += 1;
            if (id === 8) return detail({ id: 8, name: 'other-bundle', currentVersion: 1, keys: [{ key: 'B_KEY', masked: MASK }] });
            if (call === 1) return detail();
            return new Promise<SecretDetail>((resolve) => { resolveReload = resolve; });
        });

        const { rerender } = render(
            <SecretBundleSheet open onOpenChange={vi.fn()} secret={summary} onSaved={vi.fn()} />,
        );
        await screen.findByDisplayValue('API_KEY');
        await userEvent.type(screen.getByLabelText('Value for API_KEY'), 'late');
        await userEvent.click(screen.getByRole('button', { name: /^save$/i }));
        await waitFor(() => expect(vi.mocked(getSecret)).toHaveBeenCalledTimes(2));

        rerender(<SecretBundleSheet open onOpenChange={vi.fn()} secret={secondSummary} onSaved={vi.fn()} />);
        expect(await screen.findByDisplayValue('B_KEY')).toBeInTheDocument();

        resolveReload(detail());
        await waitFor(() => expect(screen.queryByDisplayValue('API_KEY')).not.toBeInTheDocument());
        expect(screen.getByDisplayValue('B_KEY')).toBeInTheDocument();
    });
});

describe('SecretBundleSheet import source drift', () => {
    it('asks for a new preview when the env file itself changed', async () => {
        vi.mocked(previewImport).mockResolvedValue({
            added: 1, changed: 0, unchanged: 0, keys: [{ key: 'NEW_KEY', status: 'added' }], fingerprint: 'f'.repeat(64),
        });
        vi.mocked(applyImport).mockRejectedValue(Object.assign(
            new Error('The env file changed since you previewed it. Preview again before importing.'),
            { status: 409, code: 'IMPORT_SOURCE_CHANGED' },
        ));
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        await userEvent.click(screen.getByRole('button', { name: /import from stack/i }));
        await userEvent.selectOptions(screen.getByLabelText('Node'), '1');
        await userEvent.type(screen.getByLabelText('Stack name'), 'visualstack');
        await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
        await screen.findByText('NEW_KEY');
        await userEvent.click(screen.getByRole('button', { name: /import & save/i }));

        await waitFor(() => expect(vi.mocked(toast.error)).toHaveBeenCalledWith(expect.stringMatching(/env file changed/i)));
        expect(vi.mocked(getSecret)).toHaveBeenCalledTimes(1);
        expect(screen.queryByText('NEW_KEY')).not.toBeInTheDocument();
    });
});

describe('SecretBundleSheet does not leave the panel stuck', () => {
    it('clears the reading state when an import field changes mid-preview', async () => {
        let resolvePreview!: (value: SecretImportPreview) => void;
        vi.mocked(previewImport).mockReturnValue(new Promise<SecretImportPreview>((resolve) => { resolvePreview = resolve; }));
        renderSheet();
        await screen.findByDisplayValue('API_KEY');

        await userEvent.click(screen.getByRole('button', { name: /import from stack/i }));
        await userEvent.selectOptions(screen.getByLabelText('Node'), '1');
        await userEvent.type(screen.getByLabelText('Stack name'), 'visualstack');
        await userEvent.click(screen.getByRole('button', { name: /preview import/i }));
        expect(await screen.findByRole('button', { name: /reading/i })).toBeDisabled();

        // Change the stack name while the request is in flight.
        await userEvent.type(screen.getByLabelText('Stack name'), '-v2');
        await waitFor(() => expect(screen.getByRole('button', { name: /preview import/i })).toBeEnabled());

        resolvePreview({ added: 0, changed: 0, unchanged: 0, keys: [], fingerprint: 'f'.repeat(64) });
        await waitFor(() => expect(screen.queryByText(/added ·/)).not.toBeInTheDocument());
    });

    it('shows the key editor, not the previous bundle error, when creating after a failed load', async () => {
        vi.mocked(getSecret).mockResolvedValueOnce(detail());
        const { rerender } = render(
            <SecretBundleSheet open onOpenChange={vi.fn()} secret={summary} onSaved={vi.fn()} />,
        );
        await screen.findByDisplayValue('API_KEY');

        vi.mocked(getSecret).mockRejectedValueOnce(new Error('The stored bundle payload could not be read'));
        rerender(<SecretBundleSheet open onOpenChange={vi.fn()} secret={{ ...summary }} onSaved={vi.fn()} />);
        expect(await screen.findByText(/could not be read/i)).toBeInTheDocument();

        rerender(<SecretBundleSheet open onOpenChange={vi.fn()} secret={null} onSaved={vi.fn()} />);
        await waitFor(() => expect(screen.queryByText(/could not be read/i)).not.toBeInTheDocument());
        expect(screen.getByPlaceholderText('app-secrets')).toBeInTheDocument();
        expect(screen.getByPlaceholderText('KEY_NAME')).toBeInTheDocument();
    });
});

describe('SecretBundleSheet unreadable payload recovery', () => {
    const unreadable = () => Object.assign(
        new Error("The stored bundle payload could not be read. Replace the bundle's values to recover it."),
        { status: 500, code: 'SECRET_PAYLOAD_UNREADABLE' },
    );

    it('reports unknown keys and replaces the payload when the stored version cannot be read', async () => {
        vi.mocked(getSecret).mockRejectedValue(unreadable());
        renderSheet();
        expect(await screen.findByText(/could not be read/i)).toBeInTheDocument();
        expect(screen.getByText(/keys unknown/i)).toBeInTheDocument();
        expect(screen.queryByText(/v1 · 0 keys/i)).not.toBeInTheDocument();

        await userEvent.click(screen.getByRole('button', { name: /replace values/i }));
        expect(screen.getByText(/enter the complete key\/value set/i)).toBeInTheDocument();
        await userEvent.type(screen.getByPlaceholderText('KEY_NAME'), 'RECOVERED');
        await userEvent.type(screen.getByLabelText('Value'), 'restored');
        await userEvent.click(screen.getByRole('button', { name: /^save$/i }));

        await waitFor(() => expect(vi.mocked(replaceSecret)).toHaveBeenCalledWith(7, {
            expectedVersion: 3,
            kv: { RECOVERED: 'restored' },
            description: undefined,
            note: undefined,
        }));
        expect(vi.mocked(patchSecret)).not.toHaveBeenCalled();
    });

    it('does not offer replace for a load error that is not an unreadable payload', async () => {
        vi.mocked(getSecret).mockRejectedValue(Object.assign(new Error('Failed to load secret'), { status: 500 }));
        renderSheet();
        expect(await screen.findByText(/failed to load secret/i)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /replace values/i })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    });

    it('leaves replace mode and reloads when a replace hits a version conflict', async () => {
        vi.mocked(getSecret)
            .mockRejectedValueOnce(unreadable())
            .mockResolvedValueOnce(detail({
                currentVersion: 4,
                keyCount: 1,
                keys: [{ key: 'THEIRS', masked: MASK }],
            }));
        vi.mocked(replaceSecret).mockRejectedValueOnce(Object.assign(
            new Error('This bundle changed since you opened it.'),
            { status: 409, currentVersion: 4 },
        ));
        renderSheet();

        await screen.findByText(/could not be read/i);
        await userEvent.click(screen.getByRole('button', { name: /replace values/i }));
        await userEvent.type(screen.getByPlaceholderText('KEY_NAME'), 'MINE');
        await userEvent.type(screen.getByLabelText('Value'), 'typed');
        await userEvent.click(screen.getByRole('button', { name: /^save$/i }));

        // The conflict means another replace won and made the payload readable,
        // so the sheet reloads it instead of keeping a retry that would be refused.
        await waitFor(() => expect(vi.mocked(getSecret)).toHaveBeenCalledTimes(2));
        expect(await screen.findByDisplayValue('THEIRS')).toBeInTheDocument();
        expect(screen.queryByText(/replacing all values/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/enter the complete key\/value set/i)).not.toBeInTheDocument();
        expect(screen.queryByDisplayValue('MINE')).not.toBeInTheDocument();

        // The normal per-key editor is back and saves at the winning version.
        await userEvent.type(screen.getByLabelText('Value for THEIRS'), 'rotated');
        await userEvent.click(screen.getByRole('button', { name: /^save$/i }));
        await waitFor(() => expect(vi.mocked(patchSecret)).toHaveBeenCalledWith(7, expect.objectContaining({
            expectedVersion: 4,
            ops: [{ op: 'set', key: 'THEIRS', value: 'rotated' }],
        })));
        expect(vi.mocked(replaceSecret)).toHaveBeenCalledTimes(1);
    });

    it('keeps the winning version when the reload after a replace conflict is still unreadable', async () => {
        vi.mocked(getSecret).mockRejectedValue(unreadable());
        vi.mocked(replaceSecret).mockRejectedValueOnce(Object.assign(
            new Error('This bundle changed since you opened it.'),
            { status: 409, currentVersion: 4 },
        ));
        renderSheet();

        await screen.findByText(/could not be read/i);
        await userEvent.click(screen.getByRole('button', { name: /replace values/i }));
        await userEvent.type(screen.getByPlaceholderText('KEY_NAME'), 'MINE');
        await userEvent.type(screen.getByLabelText('Value'), 'typed');
        await userEvent.click(screen.getByRole('button', { name: /^save$/i }));

        await waitFor(() => expect(vi.mocked(getSecret)).toHaveBeenCalledTimes(2));
        await userEvent.click(await screen.findByRole('button', { name: /replace values/i }));
        await userEvent.type(screen.getByPlaceholderText('KEY_NAME'), 'MINE2');
        await userEvent.type(screen.getByLabelText('Value'), 'typed');
        await userEvent.click(screen.getByRole('button', { name: /^save$/i }));

        await waitFor(() => expect(vi.mocked(replaceSecret)).toHaveBeenCalledTimes(2));
        expect(vi.mocked(replaceSecret).mock.calls[1][1].expectedVersion).toBe(4);
    });
});

describe('SecretBundleSheet key counts and helper copy', () => {
    const unreadable = () => Object.assign(
        new Error("The stored bundle payload could not be read. Replace the bundle's values to recover it."),
        { status: 500, code: 'SECRET_PAYLOAD_UNREADABLE' },
    );

    it('shows no key count while the stored payload is unreadable', async () => {
        vi.mocked(getSecret).mockRejectedValue(unreadable());
        renderSheet();
        await screen.findByText(/could not be read/i);
        expect(screen.getByRole('tab', { name: 'Keys' })).toBeInTheDocument();
        expect(screen.queryByRole('tab', { name: 'Keys 0' })).not.toBeInTheDocument();
    });

    it('uses replace-specific helper copy and no zero badge, then counts typed keys', async () => {
        vi.mocked(getSecret).mockRejectedValue(unreadable());
        renderSheet();
        await screen.findByText(/could not be read/i);

        await userEvent.click(screen.getByRole('button', { name: /replace values/i }));
        expect(screen.getByRole('tab', { name: 'Keys' })).toBeInTheDocument();
        expect(screen.getByText(/each row is written exactly as typed/i)).toBeInTheDocument();
        expect(screen.queryByText(/clearing a field leaves the stored value/i)).not.toBeInTheDocument();

        await userEvent.type(screen.getByPlaceholderText('KEY_NAME'), 'RECOVERED');
        expect(await screen.findByRole('tab', { name: 'Keys1' })).toBeInTheDocument();
    });

    it('keeps the masked-edit helper copy in the normal editor', async () => {
        renderSheet();
        await screen.findByDisplayValue('API_KEY');
        expect(screen.getByText(/clearing a field leaves the stored value/i)).toBeInTheDocument();
        expect(screen.queryByText(/each row is written exactly as typed/i)).not.toBeInTheDocument();
    });
});
