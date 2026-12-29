import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Settings } from 'lucide-react';

export type Network2DView = 'areas' | 'relationships';

export interface WorkspacePreferences {
  showAnalysisIndicators: boolean;
  showGraphTips: boolean;
  showLiveNotices: boolean;
  disableTransitionalAnimations: boolean;
  showChatSuggestions: boolean;
  network2dView?: Network2DView;
}
const preferenceKey = 'prebase_workspace_preferences_v1';
const defaults: WorkspacePreferences = {
  showAnalysisIndicators: true,
  showGraphTips: true,
  showLiveNotices: true,
  disableTransitionalAnimations: false,
  showChatSuggestions: true,
};
export function readWorkspacePreferences(): WorkspacePreferences {
  try {
    const raw = localStorage.getItem(preferenceKey);
    if (!raw) return { ...defaults };
    const stored: unknown = JSON.parse(raw);
    const value =
      stored && typeof stored === 'object' && !Array.isArray(stored)
        ? (stored as Record<string, unknown>)
        : {};
    const result: WorkspacePreferences = {
      showAnalysisIndicators:
        typeof value.showAnalysisIndicators === 'boolean'
          ? value.showAnalysisIndicators
          : defaults.showAnalysisIndicators,
      showGraphTips:
        typeof value.showGraphTips === 'boolean' ? value.showGraphTips : defaults.showGraphTips,
      showLiveNotices:
        typeof value.showLiveNotices === 'boolean'
          ? value.showLiveNotices
          : defaults.showLiveNotices,
      disableTransitionalAnimations:
        typeof value.disableTransitionalAnimations === 'boolean'
          ? value.disableTransitionalAnimations
          : defaults.disableTransitionalAnimations,
      showChatSuggestions:
        typeof value.showChatSuggestions === 'boolean'
          ? value.showChatSuggestions
          : defaults.showChatSuggestions,
    };
    if (value.network2dView === 'relationships' || value.network2dView === 'areas') {
      result.network2dView = value.network2dView;
    }
    return result;
  } catch {
    return { ...defaults };
  }
}
export function writeWorkspacePreferences(value: WorkspacePreferences) {
  try { localStorage.setItem(preferenceKey, JSON.stringify(value)); return true; } catch { return false; }
}
export type SettingsCategory = 'ai' | 'appearance' | 'graph' | 'analysis';
interface Props {
  onClose: () => void;
  visible?: boolean;
  onCategoryChange?: (category: SettingsCategory) => void;
  initialCategory: SettingsCategory;
  theme: 'dark' | 'light';
  toggleTheme: () => void;
  hideLabels: boolean;
  toggleHideLabels: () => void;
  preferences: WorkspacePreferences;
  onPreferences: (value: WorkspacePreferences | ((prev: WorkspacePreferences) => WorkspacePreferences)) => void;
  systemReducedMotion?: boolean;
  onOpenAnalysis: () => void;
  persistenceError?: boolean;
  children: React.ReactNode;
}
export function SettingsPage({ onClose, visible = true, onCategoryChange, initialCategory, theme, toggleTheme, hideLabels, toggleHideLabels, preferences, onPreferences, systemReducedMotion = false, onOpenAnalysis, persistenceError = false, children }: Props) {
  const [category, setCategory] = useState(initialCategory);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (visible) { heading.current?.focus(); setCategory(initialCategory); } }, [visible, initialCategory]);
  useEffect(() => {
    if (!visible) return;
    const handle = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, [onClose, visible]);
  return <section className="workspace-page settings-page" aria-label="Settings">
    <header className="workspace-page-header"><div><h1 ref={heading} tabIndex={-1}><Settings size={20} /> Settings</h1><p>Workspace preferences and AI configuration</p></div><button type="button" className="workspace-button" onClick={onClose}><ArrowLeft size={14} /> Back to workspace</button></header>
    {persistenceError && <p className="settings-storage-notice" role="status">Browser storage is unavailable. These display preferences apply for this session only.</p>}
    <div className="settings-layout"><nav className="settings-nav" aria-label="Settings categories">
      {([['ai', 'AI & privacy'], ['appearance', 'Appearance'], ['graph', 'Graph behavior'], ['analysis', 'Analysis & help']] as const).map(([id, label]) => <button type="button" key={id} aria-current={category === id ? 'page' : undefined} onClick={() => { setCategory(id); onCategoryChange?.(id); }}>{label}</button>)}
      <span>Appearance and help are saved in this browser. AI policy is enforced by the local server.</span>
    </nav><div className="settings-scroll">
      <div hidden={category !== 'ai'} className={category === 'ai' ? 'settings-category-panel' : undefined}>{children}</div>
      {category === 'appearance' && <section key="appearance" className="settings-section settings-category-panel"><h2>Appearance</h2><p>Use the same theme and motion behavior throughout graphs, inspectors and settings.</p><label className="settings-row"><span>Light theme<small>Also available from the workspace toolbar.</small></span><input type="checkbox" checked={theme === 'light'} onChange={toggleTheme} /></label><label className="settings-row"><span>Disable transitional animations<small>Open, close, expand and collapse sidebars, switch workspace tabs, transition between 3D and 2D graphs, and show menus instantly without transition animations.</small></span><input type="checkbox" checked={preferences.disableTransitionalAnimations} onChange={e => onPreferences(prev => ({ ...prev, disableTransitionalAnimations: e.target.checked }))} /></label>{systemReducedMotion && !preferences.disableTransitionalAnimations && <p className="settings-motion-os-note" role="status">System reduced-motion preference is active; transitional animations remain disabled automatically.</p>}</section>}
      {category === 'graph' && <section key="graph" className="settings-section settings-category-panel"><h2>Graph behavior</h2><p>Keep the graph readable while navigating.</p><label className="settings-row"><span>Hide group labels during movement<small>Labels return when you release the graph.</small></span><input type="checkbox" checked={hideLabels} onChange={toggleHideLabels} /></label></section>}
      {category === 'analysis' && <section key="analysis" className="settings-section settings-category-panel"><h2>Analysis &amp; help</h2><p>Optional indicators never change analysis coverage or AI authorization.</p>{([['showAnalysisIndicators', 'Show analysis counts in navigation'], ['showGraphTips', 'Show graph navigation tips'], ['showLiveNotices', 'Show routine live update notices'], ['showChatSuggestions', 'Show suggested chat questions']] as const).map(([key, label]) => <label className="settings-row" key={key}><span>{label}</span><input type="checkbox" checked={preferences[key]} onChange={e => onPreferences(prev => ({ ...prev, [key]: e.target.checked }))} /></label>)}<button className="workspace-button" type="button" onClick={onOpenAnalysis}>Open Analysis</button></section>}
    </div></div>
  </section>;
}
