import { workspacePinAvailable } from './workspace-pin';
import { workspacePinNotice } from '../chats/context-item-producers';

const pin = {
  kind: 'active',
  root: 'machine://host/srv/app',
  executorId: 'host',
  generation: 4,
} as const;

const RUN_ID = '12345678-1234-4234-8234-123456789abc';

describe('accepted Workspace pin', () => {
  it('requires the accepted binding and generation on every attempt', () => {
    const binding = {
      workspaceRoot: pin.root,
      workspaceExecutorId: 'host',
      workspaceGeneration: 4,
    };

    expect(workspacePinAvailable(pin, binding, pin.root)).toBe(true);
    expect(
      workspacePinAvailable(
        pin,
        { ...binding, workspaceGeneration: 5 },
        pin.root,
      ),
    ).toBe(false);
    expect(
      workspacePinAvailable(
        pin,
        { ...binding, workspaceExecutorId: 'other' },
        pin.root,
      ),
    ).toBe(false);
    expect(workspacePinAvailable(pin, binding, undefined)).toBe(false);
    expect(
      workspacePinAvailable(
        { kind: 'unavailable', generation: 5 },
        binding,
        pin.root,
      ),
    ).toBe(false);
    expect(workspacePinAvailable(pin, undefined, pin.root)).toBe(false);
  });

  it('discloses the dispatch restriction and native process authority privately', () => {
    const notice = workspacePinNotice(RUN_ID, pin);
    expect(notice.data.producer).toBe('workspace');
    expect(notice.data.form).toBe('notice');
    expect(notice.data.text).toBe(
      [
        '<system-reminder producer="workspace" form="notice">',
        'Inserted by llame; not written by the user.',
        'Workspace pin is active for this Run. Workspace transitions are refused. Machine edits, writes, and Bash working directories must stay on the accepted Machine within the pinned Workspace.',
        'The pin leaves reads, Knowledge, and connector permissions unchanged. Bash retains its native authority: the pin does not inspect commands or confine processes. Scripts and previously started jobs can still affect other paths.',
        '</system-reminder>',
      ].join('\n'),
    );
    expect(notice.data.text).not.toContain('/srv/app');
    expect(
      workspacePinNotice(RUN_ID, { kind: 'unavailable', generation: 5 }).data
        .text,
    ).toContain('Workspace pin is unavailable');
  });
});
