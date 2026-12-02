{{#if active}}Workspace pin is active for this Run. Workspace transitions are refused. Machine edits, writes, and Bash working directories must stay on the accepted Machine within the pinned Workspace.
{{else}}Workspace pin is unavailable for this Run. Workspace transitions, Machine edits and writes, and Bash are refused until the owner removes the pin from an idle Session.
{{/if}}
The pin leaves reads, Knowledge, and connector permissions unchanged. Bash retains its native authority: the pin does not inspect commands or confine processes. Scripts and previously started jobs can still affect other paths.
