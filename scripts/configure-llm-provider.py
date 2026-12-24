#!/usr/bin/env python3
"""Register an OpenAI-compatible LLM provider in OpenCode's global config.

Inputs (env):
  MODEL         unified model variable (JSON {"cli","apiBase",...} or legacy
                "provider/id [base]"). apiId / fallback_apiId win when present.
  LLM_BASE_URL  gateway base URL passed to the action's llm-base-url input.

Writes ~/.config/opencode/opencode.json so `opencode run --model <provider>/<id>`
resolves the provider. OPENCODE_CONFIG_CONTENT overrides project-level config but
not the global one, which is why this has to be global.

Fail-closed: malformed model variables, conflicting base URLs for one provider,
or an unparsable existing config abort instead of silently skipping/overwriting.
"""
import json
import os
import sys


def api_id(obj, key, cli):
    v = (obj.get(key) or "").strip() if isinstance(obj, dict) else ""
    if v:
        return v
    return cli.rsplit("/", 1)[-1] if "/" in cli else cli


def main() -> int:
    raw = (os.environ.get("MODEL") or "").strip()
    fallback_base = (os.environ.get("LLM_BASE_URL") or "").strip()
    if not raw:
        print("MODEL empty: refusing to guess provider", file=sys.stderr)
        return 1

    targets = []
    obj = {}
    if raw.startswith("{"):
        try:
            obj = json.loads(raw)
        except Exception as e:
            print(f"bad model JSON: {e}", file=sys.stderr)
            return 1
        if not isinstance(obj, dict):
            print("model JSON must be an object", file=sys.stderr)
            return 1
        cli = (obj.get("cli") or "").strip()
        if cli:
            targets.append((cli, api_id(obj, "apiId", cli), (obj.get("apiBase") or "").strip()))
        fcli = (obj.get("fallback_cli") or "").strip()
        if fcli:
            targets.append((fcli, api_id(obj, "fallbackApiId", fcli),
                            (obj.get("fallback_apiBase") or "").strip()))
    else:
        parts = raw.split()
        cli = parts[0] if parts else ""
        if cli:
            targets.append((cli, api_id({}, "", cli), parts[1] if len(parts) > 1 else ""))

    if not targets:
        print(f"cannot derive provider/model from MODEL: {raw}", file=sys.stderr)
        return 1

    providers = {}
    for cli, model, model_base in targets:
        tbase = model_base or fallback_base
        if not tbase:
            print(f"no base URL for {cli} (apiBase or llm-base-url)", file=sys.stderr)
            return 1
        if "/" not in cli:
            print(f"model needs provider/id form: {cli}", file=sys.stderr)
            return 1
        provider = cli.split("/", 1)[0]
        if not model:
            print(f"empty model id in: {cli}", file=sys.stderr)
            return 1
        entry = providers.setdefault(provider, {
            "name": provider,
            "env": ["LLM_API_KEY"],
            "package": "@opencode/ai/providers/openai-compatible",
            "settings": {"baseURL": tbase},
            # amr-link 的 SSE 偶尔缺 finish_reason；按完成处理，避免整轮 review 红。
            "compatibility": {"requireFinishReason": False},
            "models": {},
        })
        if entry["settings"]["baseURL"] != tbase:
            print(f"provider {provider} has conflicting base URLs: "
                  f"{entry['settings']['baseURL']} vs {tbase}", file=sys.stderr)
            return 1
        entry["models"][model] = {}

    path = os.path.expanduser("~/.config/opencode/opencode.json")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    cfg = {}
    if os.path.exists(path):
        try:
            with open(path) as f:
                cfg = json.load(f)
        except Exception as e:
            print(f"refuse to overwrite unparsable {path}: {e}", file=sys.stderr)
            return 1
        if not isinstance(cfg, dict):
            print(f"refuse to overwrite non-object {path}", file=sys.stderr)
            return 1
    disk_providers = cfg.setdefault("providers", {})
    for provider, entry in providers.items():
        disk = disk_providers.get(provider)
        if disk:
            disk_base = ((disk.get("settings") or {}).get("baseURL") or "").strip()
            if disk_base and disk_base != entry["settings"]["baseURL"]:
                print(f"on-disk provider {provider} baseURL {disk_base} conflicts with "
                      f"{entry['settings']['baseURL']}", file=sys.stderr)
                return 1
            models = disk.setdefault("models", {})
            models.update(entry["models"])
            entry = disk
        disk_providers[provider] = entry
    with open(path, "w") as f:
        json.dump(cfg, f, indent=2)
    for provider, entry in providers.items():
        models = ", ".join(entry["models"])
        print(f"configured provider {provider}: {models} @ {entry['settings']['baseURL']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())