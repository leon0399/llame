import { workspacePinAvailable } from './workspace-pin';
import { workspacePinNotice } from '../../chats/context-item-producers';

const pin = { root: 'machine://host/srv/app', pin: 'workspace-write' } as const;

const RUN_ID = '12345678-1234-4234-8234-123456789abc';

describe('inherited Chat Workspace pin', () => {
  it('checks the inherited Chat Workspace on every attempt', () => {
    expect(workspacePinAvailable(pin, pin.root)).toBe(true);
    expect(workspacePinAvailable(pin, 'machine://host/elsewhere')).toBe(false);
    expect(workspacePinAvailable(pin, undefined)).toBe(false);
    expect(
      workspacePinAvailable({ root: null, pin: 'workspace-write' }, undefined),
    ).toBe(false);
    expect(workspacePinAvailable({ root: pin.root, pin: null }, pin.root)).toBe(
      false,
    );
  });

  it('discloses the dispatch restriction and native process authority privately', () => {
    const notice = workspacePinNotice(RUN_ID, pin);
    expect(notice.data.producer).toBe('workspace');
    expect(notice.data.form).toBe('notice');
    expect(notice.data.payload).toStrictEqual({ pin: 'workspace-write' });
    expect(notice.data.text).toBe(
      [
        '<system-reminder producer="workspace" form="notice">',
        'Inserted by Stead; not written by the user.',
        'Workspace pin is active for this Run. Workspace transitions are refused. Machine edits, writes, and Bash working directories must stay on the accepted Machine within the pinned Workspace.',
        'The pin leaves reads, Knowledge, and connector permissions unchanged. Bash retains its native authority: the pin does not inspect commands or confine processes. Scripts and previously started jobs can still affect other paths.',
        '</system-reminder>',
      ].join('\n'),
    );
    expect(notice.data.text).not.toContain('/srv/app');
    expect(
      workspacePinNotice(RUN_ID, { root: null, pin: 'workspace-write' }).data
        .text,
    ).toContain('Workspace pin is unavailable');
  });
});
