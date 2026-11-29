import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { AiSettingsModal } from '../AiSettingsModal';

describe('AiSettingsModal', () => {
  it('renders nothing when closed', () => {
    const html = renderToStaticMarkup(
      <AiSettingsModal
        isOpen={false}
        onClose={() => {}}
        viewContext={{ kind: 'working-tree' }}
        workingTreeRevision={1}
        activeSnapshot={null}
        selectedNodeId={null}
        isCompareMode={false}
      />
    );
    expect(html).toBe('');
  });

  it('renders accessible dialog, BYOK privacy lead, and diagnostic controls when open', () => {
    const html = renderToStaticMarkup(
      <AiSettingsModal
        isOpen={true}
        onClose={() => {}}
        viewContext={{ kind: 'working-tree' }}
        workingTreeRevision={1}
        activeSnapshot={null}
        selectedNodeId={null}
        isCompareMode={false}
      />
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('AI Settings');
    expect(html).toContain('Use your own Gemini Developer API key (BYOK)');
  });
});
