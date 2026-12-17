import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  MAX_COMPOSER_LENGTH,
  MAX_SCORE_BYTES,
  MAX_TAGS,
  MAX_TAG_LENGTH,
  MAX_TITLE_LENGTH,
  SCORE_CATEGORIES,
  SCORE_SECTIONS,
  categoryLabel,
  formatFromFileName,
  formatScoreDate,
  formatScoreSize,
  guessScoreMetadata,
  isScoreCategory,
  isScoreSection,
  matchesQuery,
  sectionLabel,
  stripExtension,
  type AuthMeResponse,
  type LibraryListResponse,
  type LibraryScore,
  type ScoreCategoryId,
  type ScoreSectionId,
} from "../../shared/scoreLibrary";
import {
  LIBRARY_AUTH_EVENT,
  deleteLibraryScore,
  fetchAuthMe,
  fetchLibraryScores,
  libraryLoginUrl,
  logoutLibrary,
  startNativeLibraryLogin,
  uploadLibraryScore,
} from "../library/libraryClient";
import { isNativeApp } from "../platform";
import { StudioIcon } from "./StudioIcon";
import { exampleScores, type ExampleScore } from "../musicxml/exampleScores";

export interface LibraryPreset {
  section?: ScoreSectionId;
  category?: ScoreCategoryId | "all";
}

interface Props {
  open: boolean;
  preset?: LibraryPreset | null;
  notice?: string | null;
  onClose: () => void;
  onOpenScore: (score: LibraryScore) => void | Promise<void>;
  onOpenBuiltIn?: (example: ExampleScore) => void;
  onLibraryChanged?: () => void;
}

/** Built-in example scores folded into the online library's 练习曲 category (offline-ready). */
const BUILTIN_SCORES: LibraryScore[] = exampleScores.map((ex) => ({
  id: `builtin:${ex.title}`,
  title: ex.title,
  composer: ex.detail,
  section: ex.section,
  category: ex.category,
  tags: ["内置示例"],
  fileName: `${ex.title}.musicxml`,
  format: "musicxml" as const,
  size: ex.xml.length,
  uploader: { login: "内置", avatarUrl: "" },
  createdAt: "2026-01-01T00:00:00Z",
}));

function currentLibraryNext(): string {
  const next = new URL(window.location.href);
  next.searchParams.delete("auth_error");
  next.searchParams.set("library", "1");
  return `${next.pathname}?${next.searchParams.toString()}`;
}

export function ScoreLibraryDialog({ open, preset, notice, onClose, onOpenScore, onOpenBuiltIn, onLibraryChanged }: Props) {
  const [section, setSection] = useState<ScoreSectionId>(preset?.section ?? "human");
  const [category, setCategory] = useState<ScoreCategoryId | "all">(preset?.category ?? "all");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);

  const [auth, setAuth] = useState<AuthMeResponse | null>(null);
  const [items, setItems] = useState<LibraryScore[]>([]);
  const [total, setTotal] = useState(0);
  const [facets, setFacets] = useState<LibraryListResponse["facets"] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [noticeText, setNoticeText] = useState<string | null>(notice ?? null);

  const [uploadOpen, setUploadOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [composer, setComposer] = useState("");
  const [tags, setTags] = useState("");
  const [uploadSection, setUploadSection] = useState<ScoreSectionId>(preset?.section ?? "human");
  const [uploadCategory, setUploadCategory] = useState<ScoreCategoryId | "">(
    preset?.category && preset.category !== "all" ? preset.category : "",
  );
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);

  const listRequestRef = useRef(0);
  const wasOpenRef = useRef(false);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const loadAuth = useCallback(async () => {
    try {
      setAuth(await fetchAuthMe());
    } catch {
      setAuth({ user: null, authEnabled: false });
    }
  }, []);

  const resetUploadForm = useCallback(() => {
    setFile(null);
    setTitle("");
    setComposer("");
    setTags("");
    setUploadError(null);
  }, []);

  // Keep the banner in sync when the parent reports a deep-link login result while open.
  useEffect(() => {
    setNoticeText(notice ?? null);
  }, [notice]);

  // Reset view state only on the closed -> open transition, optionally with a preset.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    setSection(preset?.section ?? "human");
    setCategory(preset?.category ?? "all");
    setQuery("");
    setDebouncedQuery("");
    setUploadOpen(false);
    setUploadSection(preset?.section ?? "human");
    setUploadCategory(preset?.category && preset.category !== "all" ? preset.category : "");
    setMessage(null);
    setActionError(null);
    setNoticeText(notice ?? null);
    resetUploadForm();
    void loadAuth();
  }, [open, preset?.section, preset?.category, notice, loadAuth, resetUploadForm]);

  // Native GitHub login completes via deep link; refresh the account state when the token changes.
  useEffect(() => {
    const onAuthChanged = () => {
      setMessage(null);
      void loadAuth();
    };
    window.addEventListener(LIBRARY_AUTH_EVENT, onAuthChanged);
    return () => window.removeEventListener(LIBRARY_AUTH_EVENT, onAuthChanged);
  }, [loadAuth]);

  // Debounce search typing before hitting the API.
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query, open]);

  // Fetch the current page whenever filters / search / refresh tick change.
  useEffect(() => {
    if (!open) return;
    const requestId = listRequestRef.current + 1;
    listRequestRef.current = requestId;
    const controller = new AbortController();
    setLoading(true);
    setListError(null);
    fetchLibraryScores(
      {
        section,
        category: category === "all" ? null : category,
        q: debouncedQuery,
      },
      controller.signal,
    )
      .then((data) => {
        if (requestId !== listRequestRef.current) return;
        setItems(data.items);
        setTotal(data.total);
        setFacets(data.facets);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || requestId !== listRequestRef.current) return;
        setListError(error instanceof Error ? error.message : "无法加载在线曲谱库");
        setLoading(false);
      });
    return () => controller.abort();
  }, [open, section, category, debouncedQuery, refreshTick]);

  // Show as a native modal dialog (top layer, backdrop, built-in focus handling).
  useEffect(() => {
    const el = dialogRef.current;
    if (!open || !el) return;
    if (typeof el.showModal === "function") {
      try {
        el.showModal();
      } catch {
        el.open = true;
      }
    } else {
      el.open = true;
    }
  }, [open]);

  // Close on Escape while open.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const refresh = () => {
    setRefreshTick((tick) => tick + 1);
    onLibraryChanged?.();
  };

  const handleLogin = () => {
    setActionError(null);
    if (isNativeApp()) {
      setMessage("正在打开浏览器进行 GitHub 授权，完成后会自动返回应用。");
      void startNativeLibraryLogin(currentLibraryNext()).catch((error: unknown) => {
        setMessage(null);
        setActionError(error instanceof Error ? error.message : "无法打开 GitHub 登录页面");
      });
      return;
    }
    window.location.href = libraryLoginUrl(currentLibraryNext());
  };

  const handleLogout = async () => {
    try {
      await logoutLibrary();
      setAuth((prev) => (prev ? { ...prev, user: null } : prev));
      setUploadOpen(false);
      resetUploadForm();
      setMessage("已退出登录");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "退出登录失败");
    }
  };

  const handleLoadMore = async () => {
    if (loadingMore || items.length >= total) return;
    setLoadingMore(true);
    try {
      const data = await fetchLibraryScores({
        section,
        category: category === "all" ? null : category,
        q: debouncedQuery,
        offset: items.length,
      });
      setItems((prev) => [...prev, ...data.items]);
      setTotal(data.total);
      setFacets(data.facets);
    } catch (error) {
      setListError(error instanceof Error ? error.message : "加载更多曲谱失败");
    } finally {
      setLoadingMore(false);
    }
  };

  const handlePickFile = async (picked: File | null) => {
    setUploadError(null);
    if (!picked) return;
    const format = formatFromFileName(picked.name);
    if (!format) {
      setUploadError("仅支持 .musicxml、.xml 或 .mxl 格式的乐谱");
      return;
    }
    if (picked.size > MAX_SCORE_BYTES) {
      setUploadError(`乐谱文件不能超过 ${Math.round(MAX_SCORE_BYTES / (1024 * 1024))} MB`);
      return;
    }
    setFile(picked);
    setTitle(stripExtension(picked.name).slice(0, MAX_TITLE_LENGTH));
    if (format !== "mxl" && typeof picked.slice === "function") {
      try {
        const head = await picked.slice(0, 256 * 1024).text();
        const guessed = guessScoreMetadata(head);
        if (guessed.title) setTitle(guessed.title.slice(0, MAX_TITLE_LENGTH));
        if (guessed.composer) setComposer(guessed.composer.slice(0, MAX_COMPOSER_LENGTH));
      } catch {
        // Metadata extraction is best-effort only.
      }
    }
  };

  const handleUploadSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setUploadError(null);
    if (!file) {
      setUploadError("请选择要上传的乐谱文件");
      return;
    }
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setUploadError("请填写曲谱标题");
      return;
    }
    if (!isScoreCategory(uploadCategory)) {
      setUploadError("请选择曲谱子分类");
      return;
    }
    if (!isScoreSection(uploadSection)) {
      setUploadError("请选择曲谱分区");
      return;
    }
    setUploading(true);
    try {
      const uploaded = await uploadLibraryScore({
        file,
        title: trimmedTitle,
        composer: composer.trim(),
        section: uploadSection,
        category: uploadCategory,
        tags,
      });
      setUploadOpen(false);
      resetUploadForm();
      setSection(uploaded.section);
      setCategory(uploaded.category);
      setQuery("");
      setDebouncedQuery("");
      setMessage(`已上传《${uploaded.title}》到${sectionLabel(uploaded.section)} · ${categoryLabel(uploaded.category)}`);
      setNoticeText(null);
      void loadAuth();
      refresh();
    } catch (error) {
      const text = error instanceof Error ? error.message : "上传失败";
      setUploadError(text);
      if (text.includes("登录")) void loadAuth();
    } finally {
      setUploading(false);
    }
  };

  const handleDelete = async (score: LibraryScore) => {
    if (typeof window.confirm === "function" && !window.confirm(`确定删除《${score.title}》吗？此操作不可恢复。`)) {
      return;
    }
    setPendingDelete(score.id);
    setActionError(null);
    try {
      await deleteLibraryScore(score.id);
      setMessage(`已删除《${score.title}》`);
      refresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "删除失败");
    } finally {
      setPendingDelete(null);
    }
  };

  const handleOpenScore = async (score: LibraryScore) => {
    setActionError(null);
    try {
      if (score.id.startsWith("builtin:") && onOpenBuiltIn) {
        const example = exampleScores.find((ex) => `builtin:${ex.title}` === score.id);
        if (example) {
          onOpenBuiltIn(example);
          onClose();
          return;
        }
      }
      await onOpenScore(score);
      onClose();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "无法打开该曲谱");
    }
  };

  const user = auth?.user ?? null;
  const canDelete = (score: LibraryScore) =>
    Boolean(user && score.uploader.login.toLowerCase() === user.login.toLowerCase());
  const hasMore = items.length < total;

  // Built-in examples always appear under 乐谱 · 练习曲 (offline-ready), merged with online results.
  const visibleBuiltIns = BUILTIN_SCORES.filter((score) => {
    if (score.section !== section) return false;
    if (category !== "all" && score.category !== category) return false;
    if (debouncedQuery && !matchesQuery(score, debouncedQuery)) return false;
    return true;
  });
  const displayItems = [...visibleBuiltIns, ...items];

  return (
    <dialog
      ref={dialogRef}
      className="score-library-dialog"
      aria-labelledby="library-heading"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="library-inner">
        <header className="library-head">
          <div>
            <h2 id="library-heading"><StudioIcon name="cloud" size={20} />在线曲谱库</h2>
            <p>在线获取 MusicXML 乐谱，登录 GitHub 后可上传与分享。</p>
          </div>
          <div className="library-account">
            {user ? (
              <span className="library-user">
                {user.avatarUrl ? (
                  <img src={user.avatarUrl} alt="" width={24} height={24} referrerPolicy="no-referrer" />
                ) : (
                  <span className="library-avatar" aria-hidden="true">{user.login.slice(0, 1).toUpperCase()}</span>
                )}
                <span className="library-user-name" title={user.login}>{user.name || user.login}</span>
                <button type="button" onClick={() => void handleLogout()}>退出</button>
              </span>
            ) : (
              <button
                type="button"
                className="library-login"
                onClick={handleLogin}
                disabled={!auth || !auth.authEnabled}
                title={auth && !auth.authEnabled ? "当前站点尚未配置 GitHub 登录" : undefined}
              >
                <StudioIcon name="user" size={16} />
                {auth?.devAuth ? "本地测试登录" : "使用 GitHub 登录"}
              </button>
            )}
            <button type="button" className="library-close" onClick={onClose} aria-label="关闭在线曲谱库">
              <StudioIcon name="close" size={18} />
            </button>
          </div>
        </header>

        <div className="library-tabs" role="tablist" aria-label="曲谱分区">
          {SCORE_SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={section === item.id}
              className={section === item.id ? "active" : undefined}
              onClick={() => {
                setSection(item.id);
                setCategory("all");
              }}
            >
              <span>{item.label}</span>
              <em>{facets?.sections[item.id] ?? 0}</em>
            </button>
          ))}
        </div>

        <div className="library-toolbar">
          <label className="library-search">
            <StudioIcon name="search" size={17} />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索曲名、作者、标签或上传者"
              aria-label="搜索曲谱"
              maxLength={80}
            />
            {query && (
              <button type="button" onClick={() => setQuery("")} aria-label="清除搜索">
                <StudioIcon name="close" size={14} />
              </button>
            )}
          </label>
          {user ? (
            <button
              type="button"
              className="library-upload-toggle"
              onClick={() => {
                setUploadOpen((prev) => !prev);
                setUploadError(null);
                setMessage(null);
              }}
              aria-expanded={uploadOpen}
            >
              <StudioIcon name={uploadOpen ? "close" : "upload"} size={16} />
              {uploadOpen ? "收起上传" : "上传曲谱"}
            </button>
          ) : (
            <button
              type="button"
              className="library-upload-toggle"
              onClick={handleLogin}
              disabled={!auth || !auth.authEnabled}
            >
              <StudioIcon name="upload" size={16} />
              登录后上传
            </button>
          )}
        </div>

        <div className="library-categories" role="group" aria-label="曲谱子分类">
          <button
            type="button"
            className={category === "all" ? "active" : undefined}
            aria-pressed={category === "all"}
            onClick={() => setCategory("all")}
          >
            全部
          </button>
          {SCORE_CATEGORIES.map((item) => (
            <button
              key={item.id}
              type="button"
              className={category === item.id ? "active" : undefined}
              aria-pressed={category === item.id}
              onClick={() => setCategory(item.id)}
            >
              {item.label}
              <em>{facets?.categories[section]?.[item.id] ?? 0}</em>
            </button>
          ))}
        </div>

        {noticeText && <p className="library-message" role="status">{noticeText}</p>}
        {message && <p className="library-message library-message-success" role="status">{message}</p>}
        {actionError && <p className="library-message library-message-error" role="alert">{actionError}</p>}
        {auth && !auth.authEnabled && !user && (
          <p className="library-message">当前站点尚未配置 GitHub 登录，暂时只能浏览与检索曲谱。</p>
        )}

        {uploadOpen && user && (
          <form className="library-upload-form" onSubmit={(event) => void handleUploadSubmit(event)}>
            <h3>上传曲谱</h3>
            <div className="library-upload-grid">
              <label className="library-file-picker">
                <input
                  type="file"
                  onChange={(event: ChangeEvent<HTMLInputElement>) => {
                    void handlePickFile(event.target.files?.[0] ?? null);
                    event.target.value = "";
                  }}
                />
                <StudioIcon name="upload" size={17} />
                <span>{file ? file.name : "选择 .musicxml / .xml / .mxl 文件"}</span>
              </label>
              <label>
                <span>标题</span>
                <input
                  type="text"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={MAX_TITLE_LENGTH}
                  placeholder="曲谱标题"
                  required
                />
              </label>
              <label>
                <span>作者 / 作曲家</span>
                <input
                  type="text"
                  value={composer}
                  onChange={(event) => setComposer(event.target.value)}
                  maxLength={MAX_COMPOSER_LENGTH}
                  placeholder="可选"
                />
              </label>
              <label>
                <span>子分类</span>
                <select
                  value={uploadCategory}
                  onChange={(event) => setUploadCategory(event.target.value as ScoreCategoryId | "")}
                  required
                >
                  <option value="" disabled>选择子分类</option>
                  {SCORE_CATEGORIES.map((item) => (
                    <option key={item.id} value={item.id}>{item.label}</option>
                  ))}
                </select>
              </label>
              <label>
                <span>标签</span>
                <input
                  type="text"
                  value={tags}
                  onChange={(event) => setTags(event.target.value)}
                  placeholder={`用逗号分隔，最多 ${MAX_TAGS} 个，每个不超过 ${MAX_TAG_LENGTH} 字`}
                />
              </label>
              <fieldset className="library-section-pick">
                <legend>分区</legend>
                {SCORE_SECTIONS.map((item) => (
                  <label key={item.id}>
                    <input
                      type="radio"
                      name="library-upload-section"
                      value={item.id}
                      checked={uploadSection === item.id}
                      onChange={() => setUploadSection(item.id)}
                    />
                    {item.label}
                  </label>
                ))}
              </fieldset>
            </div>
            {uploadError && <p className="library-message library-message-error" role="alert">{uploadError}</p>}
            <div className="library-upload-actions">
              <small>上传即表示你确认拥有该曲谱的分享权利；单文件不超过 {Math.round(MAX_SCORE_BYTES / (1024 * 1024))} MB。</small>
              <button type="submit" className="library-submit" disabled={uploading}>
                {uploading ? "正在上传…" : "上传到在线曲谱库"}
              </button>
            </div>
          </form>
        )}

        <div className="library-results" aria-live="polite">
          {loading ? (
            <p className="library-state">正在加载曲谱…</p>
          ) : listError ? (
            <div className="library-state library-state-error" role="alert">
              <p>{listError}</p>
              <button type="button" onClick={() => setRefreshTick((tick) => tick + 1)}>重试</button>
            </div>
          ) : displayItems.length === 0 ? (
            <div className="library-state library-empty">
              <StudioIcon name="music" size={26} />
              <p>
                {debouncedQuery
                  ? `没有找到与“${debouncedQuery}”匹配的曲谱`
                  : category !== "all"
                    ? `${sectionLabel(section)} · ${categoryLabel(category)} 暂时还没有曲谱`
                    : `${sectionLabel(section)}分区暂时还没有曲谱`}
              </p>
              {user ? <small>点击上方“上传曲谱”分享第一份乐谱。</small> : <small>登录 GitHub 后可以上传并分享乐谱。</small>}
            </div>
          ) : (
            <>
              <p className="library-summary">
                共 {total} 份在线曲谱
                {visibleBuiltIns.length ? `，含 ${visibleBuiltIns.length} 份内置示例` : ""}
                {debouncedQuery ? `，匹配“${debouncedQuery}”` : ""}
              </p>
              <ul className="library-list">
                {displayItems.map((score) => {
                  const isBuiltIn = score.id.startsWith("builtin:");
                  return (
                  <li key={score.id} className="library-card">
                    <button type="button" className="library-card-main" onClick={() => void handleOpenScore(score)}>
                      <span className="library-card-badge">{isBuiltIn ? `内置 · ${categoryLabel(score.category)}` : categoryLabel(score.category)}</span>
                      <span className="library-card-body">
                        <strong>{score.title}</strong>
                        <small>
                          {score.composer || "佚名"} · {sectionLabel(score.section)} · {formatScoreSize(score.size)}
                        </small>
                        <small className="library-card-meta">
                          @{score.uploader.login} · {formatScoreDate(score.createdAt)}
                        </small>
                        {score.tags.length > 0 && (
                          <span className="library-tags">
                            {score.tags.map((tag) => <em key={tag}>#{tag}</em>)}
                          </span>
                        )}
                      </span>
                      <StudioIcon name="download" size={18} />
                    </button>
                    {canDelete(score) && (
                      <button
                        type="button"
                        className="library-delete"
                        onClick={() => void handleDelete(score)}
                        disabled={pendingDelete === score.id}
                        aria-label={`删除 ${score.title}`}
                      >
                        {pendingDelete === score.id ? "删除中…" : "删除"}
                      </button>
                    )}
                  </li>
                  );
                })}
              </ul>
              {hasMore && (
                <button type="button" className="library-more" onClick={() => void handleLoadMore()} disabled={loadingMore}>
                  {loadingMore ? "正在加载…" : `加载更多（还有 ${total - items.length} 份）`}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}
