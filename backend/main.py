import ast
import base64
import io
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from dataclasses import dataclass
from typing import Dict, List, Optional, Set
from uuid import uuid4


from groq import Groq
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from dotenv import load_dotenv
load_dotenv()

app = FastAPI(title="SyntaxSlayer API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

client = Groq(api_key=os.getenv("GROQ_API_KEY"))


class SymbolDoc(BaseModel):
    name: str
    symbol_type: str
    source_code: str
    generated_docstring: str


class ModuleDoc(BaseModel):
    module_path: str
    language: str
    dependencies: List[str]
    symbols: List[SymbolDoc]


class JobResult(BaseModel):
    job_id: str
    status: str
    modules: List[ModuleDoc] = Field(default_factory=list)
    generated_readme: str = ""
    total_files_parsed: int = 0
    total_functions_documented: int = 0
    total_classes_documented: int = 0
    languages_detected: List[str] = Field(default_factory=list)
    error: Optional[str] = None


class GitHubFile(BaseModel):
    path: str
    content: str


class PushToGitHubRequest(BaseModel):
    token: str
    repo: str
    files: List[GitHubFile]


@dataclass
class Symbol:
    name: str
    symbol_type: str
    source_code: str


@dataclass
class ParsedModule:
    module_path: str
    language: str
    dependencies: List[str]
    symbols: List[Symbol]


JOB_STORE: Dict[str, JobResult] = {}


def _github_request(token: str, method: str, url: str, payload: Optional[Dict] = None) -> Dict:
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        url=url,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
            "User-Agent": "SyntaxSlayer",
        },
    )
    try:
        with urllib.request.urlopen(request) as response:
            raw = response.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        details = exc.read().decode("utf-8", errors="ignore")
        try:
            parsed = json.loads(details) if details else {}
            message = parsed.get("message") or details or str(exc)
        except json.JSONDecodeError:
            message = details or str(exc)
        raise HTTPException(status_code=exc.code, detail=f"GitHub API error: {message}") from exc


def _extract_python_dependencies(code: str) -> List[str]:
    deps: Set[str] = set()
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return []

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                deps.add(alias.name)
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            deps.add(module)
    return sorted(dep for dep in deps if dep)


def _extract_python_symbols(code: str) -> List[Symbol]:
    symbols: List[Symbol] = []
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return symbols

    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            start = getattr(node, "lineno", None)
            end = getattr(node, "end_lineno", None)
            if not start or not end:
                continue
            snippet = "\n".join(code.splitlines()[start - 1 : end])
            symbol_type = "class" if isinstance(node, ast.ClassDef) else "function"
            symbols.append(Symbol(name=node.name, symbol_type=symbol_type, source_code=snippet))
    return symbols


def _extract_js_dependencies(code: str) -> List[str]:
    deps: Set[str] = set()
    import_matches = re.findall(r"import\s+.*?\s+from\s+['\"](.*?)['\"]", code)
    require_matches = re.findall(r"require\(['\"](.*?)['\"]\)", code)
    for dep in import_matches + require_matches:
        deps.add(dep)
    return sorted(deps)


def _extract_block(code: str, start_index: int) -> str:
    brace_idx = code.find("{", start_index)
    if brace_idx == -1:
        line_end = code.find("\n", start_index)
        if line_end == -1:
            return code[start_index:].strip()
        return code[start_index:line_end].strip()

    depth = 0
    i = brace_idx
    while i < len(code):
        ch = code[i]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return code[start_index : i + 1].strip()
        i += 1
    return code[start_index:].strip()


def _extract_js_symbols(code: str) -> List[Symbol]:
    symbols: List[Symbol] = []
    patterns = [
        (r"(function\s+([A-Za-z_\$][\w\$]*)\s*\(.*?\)\s*\{)", "function", 2),
        (r"(const\s+([A-Za-z_\$][\w\$]*)\s*=\s*(?:async\s*)?\(.*?\)\s*=>\s*\{)", "function", 2),
        (r"(class\s+([A-Za-z_\$][\w\$]*)\s*(?:extends\s+[A-Za-z_\$][\w\$]*)?\s*\{)", "class", 2),
    ]

    seen_ranges: Set[str] = set()
    for pattern, symbol_type, name_group in patterns:
        for match in re.finditer(pattern, code, flags=re.DOTALL):
            name = match.group(name_group)
            start = match.start(1)
            block = _extract_block(code, start)
            if block in seen_ranges:
                continue
            seen_ranges.add(block)
            symbols.append(Symbol(name=name, symbol_type=symbol_type, source_code=block))
    return symbols


def _extract_files_from_zip(uploaded_file: UploadFile) -> Dict[str, str]:
    data = uploaded_file.file.read()
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise HTTPException(status_code=400, detail="Invalid ZIP file.") from exc

    files: Dict[str, str] = {}
    for name in zf.namelist():
        if name.endswith("/") or "__MACOSX" in name:
            continue
        lowered = name.lower()
        if not (
            lowered.endswith(".py")
            or lowered.endswith(".js")
            or lowered.endswith(".ts")
            or lowered.endswith(".jsx")
        ):
            continue
        with zf.open(name) as f:
            raw_bytes = f.read()
            try:
                files[name] = raw_bytes.decode("utf-8")
            except UnicodeDecodeError:
                files[name] = raw_bytes.decode("latin-1", errors="ignore")
    return files


def _parse_modules(files: Dict[str, str]) -> List[ParsedModule]:
    modules: List[ParsedModule] = []
    for path, code in files.items():
        if path.endswith(".py"):
            modules.append(
                ParsedModule(
                    module_path=path,
                    language="python",
                    dependencies=_extract_python_dependencies(code),
                    symbols=_extract_python_symbols(code),
                )
            )
        elif path.endswith(".js") or path.endswith(".ts") or path.endswith(".jsx"):
            modules.append(
                ParsedModule(
                    module_path=path,
                    language="javascript",
                    dependencies=_extract_js_dependencies(code),
                    symbols=_extract_js_symbols(code),
                )
            )
    return modules


def _is_rate_limit_error(exc: Exception) -> bool:
    text = str(exc).lower()
    return "429" in text or "resource_exhausted" in text or "rate limit" in text


def _generate_with_retry(prompt: str, retries: int = 3, wait_seconds: int = 60) -> str:
    attempt = 0
    while True:
        try:
            response = client.chat.completions.create(
                model="llama-3.1-8b-instant",
                messages=[{"role": "user", "content": prompt}],
            )
            content = response.choices[0].message.content if response.choices else ""
            return (content or "").strip()
        except Exception as exc:
            if _is_rate_limit_error(exc) and attempt < retries:
                attempt += 1
                time.sleep(wait_seconds)
                continue
            raise


def _generate_docstring(module_path: str, deps: List[str], symbol: Symbol) -> str:
    _ = (module_path, deps)
    response = client.chat.completions.create(
        model="llama-3.1-8b-instant",
        messages=[
            {
                "role": "user",
                "content": (
                    f"Write a short docstring for this {symbol.symbol_type} named {symbol.name}:\n"
                    f"{symbol.source_code}\n"
                    "Write only the docstring text, nothing else."
                ),
            }
        ],
    )
    return (response.choices[0].message.content or "").strip()


def _generate_readme(modules: List[ParsedModule]) -> str:
    structure_lines = []
    for module in modules:
        structure_lines.append(
            f"- {module.module_path} ({module.language}) | dependencies: {', '.join(module.dependencies) or 'None'}"
        )
        for symbol in module.symbols:
            structure_lines.append(f"  - {symbol.symbol_type}: {symbol.name}")
    structure_text = "\n".join(structure_lines) if structure_lines else "- No parsable source files found"

    prompt = f"""Generate a complete README.md for this codebase based on its structure.
Include these sections:
1) Project Overview
2) Folder/File Structure
3) Key Modules and Responsibilities
4) How to Run
5) Notes

Project structure:
{structure_text}"""

    return _generate_with_retry(prompt)


def _process_zip(uploaded_file: UploadFile) -> JobResult:
    files = _extract_files_from_zip(uploaded_file)
    modules = _parse_modules(files)

    module_docs: List[ModuleDoc] = []
    total_functions_documented = 0
    total_classes_documented = 0
    languages_detected_set: Set[str] = set()
    for module_index, module in enumerate(modules):
        symbol_docs: List[SymbolDoc] = []
        for symbol in module.symbols:
            if symbol.symbol_type == "function":
                total_functions_documented += 1
            elif symbol.symbol_type == "class":
                total_classes_documented += 1
            docstring = _generate_docstring(module.module_path, module.dependencies, symbol)
            symbol_docs.append(
                SymbolDoc(
                    name=symbol.name,
                    symbol_type=symbol.symbol_type,
                    source_code=symbol.source_code,
                    generated_docstring=docstring,
                )
            )
        module_docs.append(
            ModuleDoc(
                module_path=module.module_path,
                language=module.language,
                dependencies=module.dependencies,
                symbols=symbol_docs,
            )
        )
        languages_detected_set.add(module.language)
        if module_index < len(modules) - 1:
            time.sleep(2)

    readme = _generate_readme(modules)
    return JobResult(
        job_id="",
        status="done",
        modules=module_docs,
        generated_readme=readme,
        total_files_parsed=len(modules),
        total_functions_documented=total_functions_documented,
        total_classes_documented=total_classes_documented,
        languages_detected=sorted(languages_detected_set),
    )


@app.post("/upload")
async def upload(file: UploadFile = File(...)) -> Dict[str, str]:
    filename = file.filename or ""
    if not filename.lower().endswith(".zip"):
        raise HTTPException(status_code=400, detail="Only ZIP files are accepted.")
 

    job_id = str(uuid4())
    JOB_STORE[job_id] = JobResult(job_id=job_id, status="processing")
    try:
        result = _process_zip(file)
        result.job_id = job_id
        JOB_STORE[job_id] = result
    except Exception as exc:
        JOB_STORE[job_id] = JobResult(job_id=job_id, status="failed", error=str(exc))
    return {"job_id": job_id}


@app.get("/results/{job_id}", response_model=JobResult)
async def get_results(job_id: str) -> JobResult:
    job = JOB_STORE.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")
    return job


@app.get("/results/{job_id}/download")
async def download_results(job_id: str) -> StreamingResponse:
    job = JOB_STORE.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found.")
    if job.status != "done":
        raise HTTPException(status_code=400, detail="Job is not complete.")

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("README.md", job.generated_readme)
        for module in job.modules:
            safe_name = module.module_path.replace("/", "_").replace("\\", "_")
            lines = [f"# Module: {module.module_path}", ""]
            lines.append(f"Language: {module.language}")
            lines.append(f"Dependencies: {', '.join(module.dependencies) if module.dependencies else 'None'}")
            lines.append("")
            for symbol in module.symbols:
                lines.append(f"## {symbol.symbol_type.title()}: {symbol.name}")
                lines.append("")
                lines.append("### Generated Docstring")
                lines.append(symbol.generated_docstring)
                lines.append("")
                lines.append("### Source")
                lines.append("```")
                lines.append(symbol.source_code)
                lines.append("```")
                lines.append("")
            zf.writestr(f"docs/{safe_name}.md", "\n".join(lines))

    buffer.seek(0)
    return StreamingResponse(
        buffer,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="syntaxslayer_{job_id}.zip"'},
    )


@app.post("/push-to-github")
async def push_to_github(payload: PushToGitHubRequest) -> Dict[str, str]:
    repo = payload.repo.strip()
    token = payload.token.strip()
    if not repo or "/" not in repo:
        raise HTTPException(status_code=400, detail="Repo must be in owner/repo format.")
    if not token:
        raise HTTPException(status_code=400, detail="GitHub token is required.")
    if not payload.files:
        raise HTTPException(status_code=400, detail="No files to push.")

    owner, repo_name = repo.split("/", 1)
    _github_request(token, "GET", f"https://api.github.com/repos/{owner}/{repo_name}")

    for file in payload.files:
        path = file.path.strip().replace("\\", "/").lstrip("/")
        if not path:
            continue
        encoded_path = urllib.parse.quote(path, safe="/")
        contents_url = f"https://api.github.com/repos/{owner}/{repo_name}/contents/{encoded_path}"
        sha: Optional[str] = None
        try:
            existing = _github_request(token, "GET", contents_url)
            sha = existing.get("sha")
        except HTTPException as exc:
            if exc.status_code != 404:
                raise

        commit_payload: Dict[str, str] = {
            "message": f"Update {path} via SyntaxSlayer",
            "content": base64.b64encode(file.content.encode("utf-8")).decode("utf-8"),
        }
        if sha:
            commit_payload["sha"] = sha

        _github_request(token, "PUT", contents_url, commit_payload)

    return {"message": f"Successfully pushed {len(payload.files)} files to {repo}."}