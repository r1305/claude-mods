# boss-coord

Mod de coordinacion local para Claude Code. Reimplementa la logica de negocio util de ruflo v3.88.0 (MIT, ruvnet) sin sus riesgos de seguridad. Sin red por defecto (`http_fetch` desactivada hasta definir `config.http.allowHosts`), sin telemetria, sin daemon, sin dependencias: solo Node (>= 22.13, usa `node:sqlite`).

Atribucion: la funcionalidad se reimplementa desde la especificacion, sin copiar codigo. Ver `NOTICE` (MIT, Copyright (c) 2024-2026 ruvnet).

## Que incluye (fase 1)

| Area | Detalle |
|---|---|
| Base | Store JSON con lock por archivo (espera 5 s) y escritura atomica tmp+rename; mapas sin prototipo (rechaza `__proto__`, `constructor`, `prototype`); JSON corrupto se copia a `.corrupt-<ts>`; permisos 0600/0700; validadores de id, texto (10000), ruta (4096, sin `..` ni metacaracteres) y env con lista negra. Rutas resueltas contra la raiz del proyecto (no el cwd), con realpath, sin symlinks y fuera de `.git`; una raiz que sea home o raiz de sistema se rechaza. |
| Hooks | Un solo script (`cli/boss-coord.cjs <subcomando>`): `route`, `pre-bash`, `post-edit`, `session-restore`, `session-end`, `subagent-start`, `subagent-stop`, `stop`. Todos salen 0 salvo `pre-bash` (2 = bloquear, y falla cerrado). |
| pre-bash | Analiza el comando por tokens (separadores, comillas, `$(...)`, backticks, `bash -c`, `eval`, wrappers `sudo/env/xargs/...`). No hay prefijo seguro: `git x; rm -rf ~` se bloquea. Bloquea: `rm -rf` sobre raiz/home/sistema, `git push --force`, `--no-verify`, `curl | sh`, variables `LD_PRELOAD`/`NODE_OPTIONS`/..., exfiltracion de archivos secretos, `dd`/`mkfs`. Pide confirmacion (`ask`): `git reset --hard`, `git clean`, `DROP`, `TRUNCATE`, `DELETE`/`UPDATE` sin `WHERE`, `rm -rf` fuera del proyecto, secretos literales. Si la sesion corre en `bypassPermissions`/`dontAsk`, los `ask` se convierten en bloqueo. `rm -rf` dentro del proyecto solo avisa. |
| Memoria | SQLite (`.boss-coord/memory.db`), `UNIQUE(namespace,key)`, `provenance_type` (defecto `unknown`), TTL, estado. Coseno sobre embeddings de 384 dims con **umbral unico 0.2**, RRF k=60 y recencia opcional. Limites: clave 1024, valor 1 MB, consulta 4096. Rechaza credenciales y datos personales (salvo `allowPii`) y contenido bloqueado por ChannelGuard. |
| Embeddings | Solo con modelo instalado por comando explicito y hash fijado: `node cli/boss-coord.cjs embed-install <modelo.json> --sha256 <hash>` (formato `vhm-static-v1`: tabla token -> vector Float32 de 384 dims en base64). Sin modelo, **modo estricto**: `semantic`/`hybrid` dan error (usa `mode=keyword`). `config.embedding.strict=false` activa un hash lexical marcado como degradado. El hash se re-verifica si el archivo cambia. |
| Tareas y agentes | `task_*` y `agent_*`; estados `idle/busy/terminated`; tope por swarm; salud por ventana de 20; tabla tipo->modelo configurable (`config.agentModels`, vacia por defecto). La sincronia tarea<->agente nunca sostiene dos locks a la vez (pasos secuenciales con compensacion y `coord_reconcile`). |
| Enrutado | Agente por keywords (tabla fija) con aprendizaje discriminativo (>=2 resultados, calidad >=0.65, share >=0.6). Modelo en 3 niveles: 1 codemod determinista (`dryRun` por defecto), 2 heuristica lexical, 3 tarea pesada. Los ids de modelo no estan codificados: `config.models = {tier2, tier3}`. Verificador estructural de salida. |
| Swarm y claims | Registro de swarm (topologias, tope 1-50). Claims con TTL aplicado (`expiresAt` se comprueba), proteccion por progreso (el avance renueva el TTL y da 10 min de gracia) y disputa (congela el claim hasta que otro lo resuelva). |
| Seguridad | Catalogo de inyeccion/PII/secretos, ChannelGuard heuristico, escaner de settings, HTTP saliente sin IPs privadas ni `Authorization`/`Cookie` (y solo a `config.http.allowHosts`), ejecutor con lista blanca y `shell:false`, detector de bucles (3 aviso, 5 bloqueo), compuertas destructivas. |
| Autopilot | Hook `Stop` opt-in (`autopilot action=on`), topes 50 iteraciones y 240 min, se detiene sin tareas o tras 3 iteraciones sin progreso. Usa solo el store propio. |
| MCP | Servidor stdio `boss-coord` (`node cli/boss-coord.cjs mcp`), sin HTTP ni websocket ni token. No expone ejecucion libre de shell. |
| Equipos | Buzon por archivos: `team_send` (flag `wx`) y `team_inbox` (archiva por `rename`). |

## Datos y alcance

Todo el estado vive en `<raiz del proyecto>/.boss-coord/` (con un `.gitignore` interno). Los hooks no crean nada hasta que el proyecto se inicializa (`node cli/boss-coord.cjs init` o la primera llamada MCP/`call`). No se escribe nada fuera de la raiz del proyecto: ni `~/.claude`, ni `settings.json`, ni `CLAUDE.md`, ni `MEMORY.md`.

`.boss-coord/config.json` (todo opcional, sin valores por defecto para modelos):

```json
{
  "embedding": { "strict": true },
  "models": { "tier2": "<id>", "tier3": "<id>" },
  "agentModels": { "reviewer": "<id>" },
  "exec": { "allow": { "git": ["status", "diff"] } },
  "http": { "allowHosts": ["api.ejemplo.com"] }
}
```

## Instalacion

Los hooks `route`, `pre-bash` y `post-edit` van SOLO en `~/.claude/settings.json`; `hooks/hooks.json` del plugin no los registra, asi habilitar el plugin no los duplica. El plugin registra solo `session-restore` (SessionStart), `session-end` (SessionEnd), `subagent-start`, `subagent-stop` y `stop`, y el servidor MCP.

1. Hooks `route`, `pre-bash`, `post-edit` en `~/.claude/settings.json` apuntando a la ruta absoluta del script (`node "<ruta>/plugins/boss-coord/cli/boss-coord.cjs" <subcomando>`), sin permisos `allow` nuevos.
2. Como plugin: `--plugin-dir <ruta>/plugins/boss-coord` (o desde el marketplace de este repositorio). `hooks/hooks.json` y `.mcp.json` usan `${CLAUDE_PLUGIN_ROOT}`; el servidor MCP solo se registra con el plugin.

Desde el marketplace: `/plugin install boss-coord --marketplace r1305/claude-mods`.

Ninguna via instala nada, descarga nada ni se actualiza sola.

## Pruebas

```
npm test        # node --test "test/*.test.cjs", sin dependencias
```

## Decisiones frente a ruflo

No se reproducen: escritura en `~/.claude/CLAUDE.md`, auto-aprobacion de herramientas, `terminal_execute`, funnel/telemetria, cambios a `settings.json`, auto-refresco de helpers, `npx`/`@latest`, instalacion en runtime, postinstall, proxies, descargas de binarios o modelos sin comando explicito, auto-actualizacion, plugins por defecto, auto-commit/push, daemons, workers `claude --print`, `--dangerously-skip-permissions`, federacion, ids de modelo y tarifas codificadas, variables de entorno experimentales, riesgo por prefijo seguro, AutoMemoryBridge, HNSW/RaBitQ/AgentDB/EWC/Q-learning/neural/DAA, `agent_execute`.

## Pendiente (fase 2, no implementado)

- Workflows (task/condition/wait).
- Plugins firmados con trust-policy y scan.
- Protector Anatole completo.
- Guidance gates de `continue`.
- Memoria por niveles (tiered) y consolidator.
- Pheromone-adaptive.
- Hive-mind con consenso (bft/raft/quorum) y su store unificado.

## Limitaciones conocidas

- `permissionDecision: "ask"` depende de que Claude Code lo respete en el modo de permisos activo; por eso en `bypassPermissions`/`dontAsk` se bloquea en vez de preguntar.
- El analizador de shell cubre Bash y, de forma parcial, PowerShell (`Remove-Item -Recurse`, `rd /s`); no es un parser completo de ninguno de los dos.
- `rename-identifier` es lexical (no distingue cadenas ni comentarios).
