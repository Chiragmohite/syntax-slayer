import { useEffect, useMemo, useRef, useState } from "react";

const API_BASE = import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8000";
const LOADING_STEPS = [
  "📦 Extracting ZIP...",
  "🔍 Parsing code structure...",
  "🤖 Generating AI docstrings...",
  "📝 Building README..."
];

function App() {
  const [file, setFile] = useState(null);
  const [dragging, setDragging] = useState(false);
  const [jobId, setJobId] = useState("");
  const [status, setStatus] = useState("idle");
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);
  const [copied, setCopied] = useState("");
  const [showGithubModal, setShowGithubModal] = useState(false);
  const [githubToken, setGithubToken] = useState("");
  const [githubRepo, setGithubRepo] = useState("");
  const [githubStatus, setGithubStatus] = useState("");
  const [pushingGithub, setPushingGithub] = useState(false);
  const [loadingTick, setLoadingTick] = useState(0);
  const [openModulePath, setOpenModulePath] = useState(null);
  const pollRef = useRef(null);
  const loadingTimerRef = useRef(null);

  const modules = useMemo(() => result?.modules || [], [result]);
  const hasResultPayload = Boolean(result);
  const hasGeneratedContent = Boolean(result?.generated_readme) || modules.length > 0;

  useEffect(() => {
    if (!result || status !== "done") {
      return;
    }
    const highlighter = window.hljs;
    if (!highlighter) {
      return;
    }
    document.querySelectorAll("pre code.hljs-source").forEach((block) => {
      highlighter.highlightElement(block);
    });
  }, [result, status]);

  useEffect(() => {
    return () => {
      if (pollRef.current) {
        window.clearInterval(pollRef.current);
      }
      if (loadingTimerRef.current) {
        window.clearInterval(loadingTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (status !== "processing") {
      if (loadingTimerRef.current) {
        window.clearInterval(loadingTimerRef.current);
        loadingTimerRef.current = null;
      }
      return;
    }

    setLoadingTick(0);
    loadingTimerRef.current = window.setInterval(() => {
      setLoadingTick((prev) => prev + 1);
    }, 2000);

    return () => {
      if (loadingTimerRef.current) {
        window.clearInterval(loadingTimerRef.current);
        loadingTimerRef.current = null;
      }
    };
  }, [status]);

  const onDrop = (event) => {
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    const dropped = event.dataTransfer.files?.[0];
    if (dropped) {
      setFile(dropped);
      setError("");
    }
  };

  const onFilePick = (event) => {
    const picked = event.target.files?.[0];
    if (picked) {
      setFile(picked);
      setError("");
    }
  };

  const pollResults = (id) => {
    if (pollRef.current) {
      window.clearInterval(pollRef.current);
    }

    const fetchResults = async () => {
      try {
        const res = await fetch(`${API_BASE}/results/${id}`);
        if (!res.ok) {
          throw new Error("Could not fetch job results.");
        }
        const data = await res.json();
        const normalizedStatus = data?.status || "processing";
        setStatus(normalizedStatus);
        setResult(data);
        if (normalizedStatus === "done" || normalizedStatus === "failed") {
          window.clearInterval(pollRef.current);
        }
      } catch (err) {
        setError(err.message);
        setStatus("failed");
        window.clearInterval(pollRef.current);
      }
    };

    fetchResults();
    pollRef.current = window.setInterval(fetchResults, 1500);
  };

  const upload = async () => {
    if (!file) {
      setError("Please choose a ZIP file.");
      return;
    }
    if (!file.name.toLowerCase().endsWith(".zip")) {
      setError("Only ZIP files are supported.");
      return;
    }

    setStatus("processing");
    setResult(null);
    setError("");
    setCopied("");

    const fd = new FormData();
    fd.append("file", file);

    try {
      const res = await fetch(`${API_BASE}/upload`, {
        method: "POST",
        body: fd
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.detail || "Upload failed.");
      }
      setJobId(data.job_id);
      pollResults(data.job_id);
    } catch (err) {
      setStatus("failed");
      setError(err.message);
    }
  };

  const copyText = async (key, text) => {
    await navigator.clipboard.writeText(text);
    setCopied(key);
    window.setTimeout(() => setCopied(""), 1200);
  };

  const downloadAll = () => {
    if (!jobId) {
      return;
    }
    window.open(`${API_BASE}/results/${jobId}/download`, "_blank");
  };

  const activeLoadingStep = Math.min(LOADING_STEPS.length - 1, loadingTick);
  const getCodeLanguage = (moduleLanguage) => (moduleLanguage === "python" ? "python" : "javascript");

  const formatBytes = (bytes) => {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const value = bytes / Math.pow(1024, exponent);
    return `${value.toFixed(value >= 10 || exponent === 0 ? 0 : 1)} ${units[exponent]}`;
  };

  const toSafeModuleId = (modulePath) => `module_${modulePath.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const moduleSymbolsDetailsId = (modulePath) => `symbols_${modulePath.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

  const getLanguageBadge = (language) => {
    if (language === "python") return { text: "Python", className: "python" };
    return { text: "JS", className: "javascript" };
  };

  const jumpToModule = (modulePath) => {
    setOpenModulePath(modulePath);
    const el = document.getElementById(toSafeModuleId(modulePath));
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const buildModuleMarkdown = (module) => {
    const lines = [ `# Module: ${module.module_path}`, "" ];
    lines.push(`Language: ${module.language}`);
    lines.push(`Dependencies: ${module.dependencies.length ? module.dependencies.join(", ") : "None"}`);
    lines.push("");
    module.symbols.forEach((symbol) => {
      lines.push(`## ${symbol.symbol_type[0].toUpperCase()}${symbol.symbol_type.slice(1)}: ${symbol.name}`);
      lines.push("");
      lines.push("### Generated Docstring");
      lines.push(symbol.generated_docstring);
      lines.push("");
      lines.push("### Source");
      lines.push("```");
      lines.push(symbol.source_code);
      lines.push("```");
      lines.push("");
    });
    return lines.join("\n");
  };

  const buildGithubFiles = () => {
    if (!result) {
      return [];
    }
    const files = [];
    if (result.generated_readme) {
      files.push({ path: "README.md", content: result.generated_readme });
    }
    modules.forEach((module) => {
      const safeName = module.module_path.replaceAll("/", "_").replaceAll("\\", "_");
      files.push({ path: `docs/${safeName}.md`, content: buildModuleMarkdown(module) });
    });
    return files;
  };

  const pushToGithub = async () => {
    if (!githubToken.trim() || !githubRepo.trim()) {
      setGithubStatus("Please provide both GitHub token and repo name.");
      return;
    }
    const files = buildGithubFiles();
    if (!files.length) {
      setGithubStatus("No generated files available to push.");
      return;
    }

    setPushingGithub(true);
    setGithubStatus("");
    try {
      const res = await fetch(`${API_BASE}/push-to-github`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: githubToken.trim(),
          repo: githubRepo.trim(),
          files
        })
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.detail || "Push to GitHub failed.");
      }
      setGithubStatus(data.message || "Pushed successfully.");
    } catch (err) {
      setGithubStatus(err.message || "Push to GitHub failed.");
    } finally {
      setPushingGithub(false);
    }
  };

  const expandAllFiles = () => {
    modules.forEach((m) => {
      const id = moduleSymbolsDetailsId(m.module_path);
      const el = document.getElementById(id);
      if (el) el.open = true;
    });
  };

  const collapseAllFiles = () => {
    modules.forEach((m) => {
      const id = moduleSymbolsDetailsId(m.module_path);
      const el = document.getElementById(id);
      if (el) el.open = false;
    });
  };

  return (
    <div className="appShell">
      <div className="hero">
        <div className="heroInner container">
          <div className="brand">
            <div className="logoWrap" aria-hidden="true">
              <svg width="38" height="38" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M12 18C12 13.5817 15.5817 10 20 10H44C48.4183 10 52 13.5817 52 18V46C52 50.4183 48.4183 54 44 54H20C15.5817 54 12 50.4183 12 46V18Z" stroke="url(#g)" strokeWidth="3"/>
                <path d="M20 20H44" stroke="url(#g)" strokeWidth="3" strokeLinecap="round"/>
                <path d="M20 28H36" stroke="url(#g)" strokeWidth="3" strokeLinecap="round"/>
                <path d="M20 36H44" stroke="url(#g2)" strokeWidth="3" strokeLinecap="round"/>
                <path d="M20 44H32" stroke="url(#g2)" strokeWidth="3" strokeLinecap="round"/>
                <defs>
                  <linearGradient id="g" x1="12" y1="10" x2="52" y2="54" gradientUnits="userSpaceOnUse">
                    <stop stopColor="#00D9FF"/>
                    <stop offset="1" stopColor="#00FF88"/>
                  </linearGradient>
                  <linearGradient id="g2" x1="12" y1="10" x2="52" y2="54" gradientUnits="userSpaceOnUse">
                    <stop stopColor="#00FF88"/>
                    <stop offset="1" stopColor="#00D9FF"/>
                  </linearGradient>
                </defs>
              </svg>
            </div>
            <div>
              <div className="heroAppName">SyntaxSlayer</div>
              <h2 className="heroTitle">Slay the Syntax.</h2>
              <p className="heroTagline">Auto-document your codebase in seconds.</p>
            </div>
          </div>
        </div>
      </div>

      <div className="container">
        <div className="uploadCard">
          <div
            className={`uploadDropzone ${dragging ? "dragging" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              setDragging(false);
            }}
            onDrop={onDrop}
          >
            <div className="uploadIcon" aria-hidden="true">
              <svg width="44" height="44" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M12 3v10" stroke="#00D9FF" strokeWidth="2" strokeLinecap="round"/>
                <path d="M8 7l4-4 4 4" stroke="#00FF88" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                <path d="M5 14v4a3 3 0 003 3h8a3 3 0 003-3v-4" stroke="#CFE7FF" strokeWidth="2" strokeLinecap="round"/>
              </svg>
            </div>
            <div className="uploadText">
              <p className="uploadPrompt">Drop your ZIP to slay the syntax</p>
              <p className="tiny">or</p>
              <label className="uploadPick">
                <span>Choose ZIP</span>
                <input type="file" accept=".zip,application/zip" onChange={onFilePick} />
              </label>
            </div>
            {file && (
              <div className="selectedFile">
                <div className="selectedFileName">{file.name}</div>
                <div className="selectedFileMeta">{formatBytes(file.size)}</div>
              </div>
            )}
          </div>

          <button className="primary uploadButton" onClick={upload} disabled={status === "processing"}>
            {status === "processing" ? "Working..." : "Generate Documentation"}
          </button>

          {status === "processing" && (
            <div className="loadingSteps">
              {LOADING_STEPS.map((step, index) => (
                <p
                  key={step}
                  className={`loadingStep ${index < activeLoadingStep ? "done" : ""} ${index === activeLoadingStep ? "active" : ""}`}
                >
                  {step}
                </p>
              ))}
            </div>
          )}

          {error && <p className="error">{error}</p>}

        </div>

        {hasResultPayload && (
          <div className="resultsSection">
            <div className="resultsHeader">
              <h2>Generated Documentation</h2>
              <button
                className="secondary"
                onClick={downloadAll}
                disabled={!jobId || status !== "done"}
                title={status === "done" ? "Download generated docs ZIP" : "Available after completion"}
              >
                Download All as ZIP
              </button>
              <button
                className="secondary"
                onClick={() => {
                  setGithubStatus("");
                  setShowGithubModal(true);
                }}
                disabled={status !== "done" || !hasGeneratedContent}
                title={status === "done" ? "Push generated docs to a GitHub repo" : "Available after completion"}
              >
                Push to GitHub
              </button>
              {status === "done" && hasGeneratedContent && (
                <div className="bulkButtons">
                  <button className="secondary" type="button" onClick={expandAllFiles}>
                    Expand All
                  </button>
                  <button className="secondary" type="button" onClick={collapseAllFiles}>
                    Collapse All
                  </button>
                </div>
              )}
            </div>

            {status === "done" && (
              <div className="statsBar">
                <span>
                  Files parsed: <b>{result?.total_files_parsed ?? 0}</b>
                </span>
                <span>
                  Functions documented: <b>{result?.total_functions_documented ?? 0}</b>
                </span>
                <span>
                  Classes documented: <b>{result?.total_classes_documented ?? 0}</b>
                </span>
              </div>
            )}
            {status === "failed" && (
              <p className="error">{result?.error || "Documentation generation failed."}</p>
            )}

            {status === "done" && !hasGeneratedContent && (
              <p className="state">No functions/classes were found in the uploaded project.</p>
            )}

            {status === "done" && (
              <div className="cardsGrid">
                {result?.generated_readme && (
                  <div className="moduleCard">
                    <div className="moduleCardHeader">
                      <span className="langBadge readme">README</span>
                      <h3 className="moduleTitle">README.md</h3>
                    </div>
                    <details className="moduleCardDetails" open>
                      <summary>Contents</summary>
                      <pre className="codePre">{result.generated_readme}</pre>
                      <button className="copyBtn" onClick={() => copyText("readme", result.generated_readme)}>
                        {copied === "readme" ? "Copied" : "Copy README"}
                      </button>
                    </details>
                  </div>
                )}

                {modules.map((module, moduleIndex) => {
                  const badge = getLanguageBadge(module.language);
                  return (
                    <div className="moduleCard" key={module.module_path}>
                      <div className="moduleCardHeader">
                        <span className={`langBadge ${badge.className}`}>{badge.text}</span>
                        <h3 className="moduleTitle" title={module.module_path}>
                          {module.module_path}
                        </h3>
                      </div>

                      <div className="moduleDependencies">
                        Dependencies: {module.dependencies.length ? module.dependencies.join(", ") : "None"}
                      </div>

                      <details
                        className="moduleCardDetails"
                        id={moduleSymbolsDetailsId(module.module_path)}
                        defaultOpen={moduleIndex === 0}
                      >
                        <summary>Symbols</summary>
                        {module.symbols.map((symbol) => {
                          const key = `${module.module_path}:${symbol.name}`;
                          return (
                            <details key={key} className="symbolCard">
                              <summary>
                                {symbol.symbol_type}: {symbol.name}
                              </summary>
                              <h4>Generated Docstring</h4>
                              <pre className="codePre">{symbol.generated_docstring}</pre>
                              <button className="copyBtn" onClick={() => copyText(key, symbol.generated_docstring)}>
                                {copied === key ? "Copied" : "Copy Docstring"}
                              </button>
                              <h4>Source Code</h4>
                              <pre className="codePre">
                                <code className={`hljs hljs-source language-${getCodeLanguage(module.language)}`}>
                                  {symbol.source_code}
                                </code>
                              </pre>
                            </details>
                          );
                        })}
                      </details>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
      {showGithubModal && (
        <div className="modalOverlay" onClick={() => setShowGithubModal(false)}>
          <div className="modalCard" onClick={(e) => e.stopPropagation()}>
            <h3>Push to GitHub</h3>
            <label className="modalLabel">
              GitHub Token
              <input
                type="password"
                value={githubToken}
                onChange={(e) => setGithubToken(e.target.value)}
                placeholder="ghp_xxx or github_pat_xxx"
              />
            </label>
            <label className="modalLabel">
              Repo (owner/repo)
              <input
                type="text"
                value={githubRepo}
                onChange={(e) => setGithubRepo(e.target.value)}
                placeholder="your-username/your-repo"
              />
            </label>
            {githubStatus && (
              <p className={githubStatus.toLowerCase().includes("success") ? "state" : "error"}>
                {githubStatus}
              </p>
            )}
            <div className="modalActions">
              <button className="secondary" onClick={() => setShowGithubModal(false)} disabled={pushingGithub}>
                Close
              </button>
              <button className="primary" onClick={pushToGithub} disabled={pushingGithub}>
                {pushingGithub ? "Pushing..." : "Push Now"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
