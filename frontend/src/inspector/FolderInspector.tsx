import React, { useMemo } from 'react';
import { DependencyEdge, FileNode } from '../types/graph';
import { RepositoryArea } from '../utils/repositoryAreas';
import {
  computeFolderStructuralMetrics,
  RepositoryFolderIndex,
} from '../utils/repositoryFolders';
import { getFileTypeColor } from '../graphs/network/fileTypeColors';
import { useCopyFeedback } from '../utils/clipboard';
import { useAiAskAbout } from '../components/AiTaskSession';
import { buildDefaultQuestionForRef, makeFolderRef } from '../utils/graphContextRefs';
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  Folder,
  Layers,
  MessageSquare,
  PanelRightClose,
  X,
} from 'lucide-react';

interface FolderInspectorProps {
  folderPath: string;
  folderIndex: RepositoryFolderIndex;
  edges: readonly DependencyEdge[];
  fileToAreaId: ReadonlyMap<string, string>;
  areaMap: ReadonlyMap<string, RepositoryArea>;
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;
  onClose: () => void;
  onSelectFolder: (folderPath: string) => void;
  onSelectNode: (node: FileNode) => void;
  onSelectArea?: (areaId: string) => void;
  networkViewMode?: '3d' | '2d';
  onSwitchTo3D?: () => void;
  aiEnabled?: boolean;
}

export const FolderInspector: React.FC<FolderInspectorProps> = ({
  folderPath,
  folderIndex,
  edges,
  fileToAreaId,
  areaMap,
  isCollapsed = false,
  onToggleCollapse,
  onClose,
  onSelectFolder,
  onSelectNode,
  onSelectArea,
  networkViewMode = '3d',
  onSwitchTo3D,
  aiEnabled = true,
}) => {
  const contextAskAbout = useAiAskAbout();
  const { copied, copy } = useCopyFeedback();
  const folder = folderIndex.folderMap.get(folderPath);

  const metrics = useMemo(() => {
    if (!folder) return null;
    return computeFolderStructuralMetrics(folderPath, folderIndex, edges, fileToAreaId);
  }, [folder, folderPath, folderIndex, edges, fileToAreaId]);

  if (!folder || !metrics) {
    return null;
  }

  const parentFolder = folder.parentPath
    ? folderIndex.folderMap.get(folder.parentPath)
    : null;

  const directFiles = folder.directFileIds
    .map((id) => folderIndex.nodeById.get(id))
    .filter((n): n is FileNode => Boolean(n));

  return (
    <aside className={`inspector-panel ${isCollapsed ? 'collapsed' : ''}`}>
      <div className="inspector-header">
        <div className="node-title-group">
          <Folder size={16} className="folder-inspector-icon" aria-hidden="true" />
          <h3 className="file-name">{folder.name}</h3>
        </div>
        <div className="header-action-group">
          {onToggleCollapse && (
            <button
              type="button"
              className="icon-action-btn"
              onClick={onToggleCollapse}
              title="Collapse inspector"
              aria-label="Collapse inspector"
            >
              <PanelRightClose size={15} />
            </button>
          )}
          <button
            type="button"
            className="close-btn"
            onClick={onClose}
            title="Return to repository overview"
            aria-label="Close folder view"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <div key={folder.path} className="inspector-content animate-reveal">
        {/* Path & Parent Navigation */}
        <div className="folder-path-row">
          <span className="area-path-mono mono" title={folder.path}>
            {folder.path}
          </span>
          <button
            type="button"
            className="icon-action-btn"
            onClick={() => void copy(folder.path)}
            title="Copy folder path"
            aria-label="Copy folder path"
          >
            {copied ? <Check size={13} color="#2dd4bf" /> : <Copy size={13} />}
          </button>
        </div>

        <div className="folder-nav-actions">
          <button
            type="button"
            className="folder-back-btn"
            onClick={() => (parentFolder ? onSelectFolder(parentFolder.path) : onClose())}
          >
            <ArrowLeft size={13} aria-hidden="true" />
            <span>
              {parentFolder ? `Up to ${parentFolder.name}` : 'Repository overview'}
            </span>
          </button>
          {networkViewMode === '2d' && onSwitchTo3D && (
            <button
              type="button"
              className="folder-view-3d-btn"
              onClick={onSwitchTo3D}
            >
              View in 3D
            </button>
          )}
        </div>

        {aiEnabled && contextAskAbout && (
          <div className="ai-task-panel">
            <div className="ai-task-bar">
              <button
                type="button"
                className="ai-secondary-btn ai-ask-btn"
                onClick={() => {
                  const ref = makeFolderRef(folder.path);
                  contextAskAbout(buildDefaultQuestionForRef(ref), [], [ref]);
                }}
              >
                <MessageSquare size={12} />
                <span>Ask about this</span>
              </button>
            </div>
          </div>
        )}

        {networkViewMode === '2d' && (
          <p className="folder-mode-note">
            2D Relationship Explorer remains file-focused. Select a file below to focus it.
          </p>
        )}

        {/* Deterministic Folder Metrics */}
        <div className="folder-metrics-strip">
          <div className="folder-metric-item">
            <span className="folder-metric-val">{folder.totalFiles}</span>
            <span className="folder-metric-label">
              {folder.totalFiles === 1 ? 'file' : 'files'}
            </span>
          </div>
          <div className="folder-metric-item">
            <span className="folder-metric-val">{folder.analyzedFiles}</span>
            <span className="folder-metric-label">analyzed</span>
          </div>
          {folder.unsupportedFiles > 0 && (
            <div className="folder-metric-item">
              <span className="folder-metric-val">{folder.unsupportedFiles}</span>
              <span className="folder-metric-label">unsupported</span>
            </div>
          )}
        </div>

        <div className="folder-metrics-strip secondary">
          <div className="folder-metric-item">
            <span className="folder-metric-val">{metrics.internalConnections}</span>
            <span className="folder-metric-label">internal links</span>
          </div>
          <div className="folder-metric-item">
            <span className="folder-metric-val">{metrics.outgoingConnections}</span>
            <span className="folder-metric-label">outgoing</span>
          </div>
          <div className="folder-metric-item">
            <span className="folder-metric-val">{metrics.incomingConnections}</span>
            <span className="folder-metric-label">incoming</span>
          </div>
        </div>

        {folder.languages.length > 0 && (
          <div className="folder-languages-row">
            {folder.languages.map((lang) => (
              <span key={lang} className="folder-lang-tag">
                {lang}
              </span>
            ))}
          </div>
        )}

        {/* Associated Architectural Groups */}
        {metrics.associatedAreaIds.length > 0 && (
          <div className="relations-section">
            <div className="section-title">
              <Layers size={14} className="area-inspector-icon" aria-hidden="true" />
              <h4>Architectural groups ({metrics.associatedAreaIds.length})</h4>
            </div>
            <div className="area-edges-list">
              {metrics.associatedAreaIds.map((areaId) => {
                const area = areaMap.get(areaId);
                return (
                  <button
                    key={areaId}
                    type="button"
                    className="area-relation-btn"
                    onClick={() => onSelectArea?.(areaId)}
                    title={`Inspect architectural group ${area?.name || areaId}`}
                  >
                    <div className="area-rel-info">
                      <span className="area-rel-target">{area?.name || areaId}</span>
                      <span className="area-rel-meta mono">
                        {area?.displayPath || areaId}
                        {area ? ` · ${area.fileCount} files` : ''}
                      </span>
                    </div>
                    <ChevronRight size={13} className="link-icon" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Direct Child Folders */}
        {folder.childFolderPaths.length > 0 && (
          <div className="relations-section">
            <div className="section-title">
              <Folder size={14} className="folder-inspector-icon" aria-hidden="true" />
              <h4>Folders ({folder.childFolderPaths.length})</h4>
            </div>
            <div className="area-edges-list">
              {folder.childFolderPaths.map((childPath) => {
                const child = folderIndex.folderMap.get(childPath);
                if (!child) return null;
                return (
                  <button
                    key={child.path}
                    type="button"
                    className="area-relation-btn"
                    onClick={() => onSelectFolder(child.path)}
                    title={child.path}
                  >
                    <div className="area-rel-info">
                      <span className="area-rel-target">{child.name}</span>
                      <span className="area-rel-meta">
                        {child.totalFiles} {child.totalFiles === 1 ? 'file' : 'files'}
                        {child.childFolderPaths.length > 0
                          ? ` · ${child.childFolderPaths.length} subfolders`
                          : ''}
                      </span>
                    </div>
                    <ChevronRight size={13} className="link-icon" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Direct Child Files */}
        <div className="relations-section">
          <div className="section-title">
            <h4>Files ({directFiles.length})</h4>
          </div>
          {directFiles.length === 0 ? (
            <p className="empty-hint">No direct files in this directory.</p>
          ) : (
            <div className="area-edges-list">
              {directFiles.map((file) => {
                const links =
                  (file.direct_dependency_count || 0) +
                  (file.direct_dependent_count || 0);
                return (
                  <button
                    key={file.id}
                    type="button"
                    className="area-relation-btn"
                    onClick={() => onSelectNode(file)}
                    title={file.relative_path}
                  >
                    <div className="folder-file-row-left">
                      <span
                        className="search-color-dot"
                        style={{
                          backgroundColor: getFileTypeColor(file.relative_path),
                        }}
                        aria-hidden="true"
                      />
                      <div className="area-rel-info">
                        <span className="area-rel-target">{file.filename}</span>
                        <span className="area-rel-meta">
                          {file.analysis_status === 'Unsupported'
                            ? `${file.language || 'File'} · Unsupported`
                            : `${links} ${links === 1 ? 'link' : 'links'}`}
                        </span>
                      </div>
                    </div>
                    <ChevronRight size={13} className="link-icon" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </aside>
  );
};
