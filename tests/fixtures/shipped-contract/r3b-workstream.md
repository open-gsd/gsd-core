# R3b

```bash
GSD_WS="--ws a"
gsd_run query init.execute-phase 2
gsd_run query init.execute-phase 2 ${GSD_WS:+$GSD_WS}
gsd_run query init.execute-phase 2 {GSD_WS}
gsd_run query init.execute-phase 2 --ws=${GSD_WS}
```

```bash
gsd_run query init.execute-phase 2 ${GSD_WS:+--ws=${GSD_WS##* }}
```

```bash
: "${GSD_WS?}"
gsd_run query init.execute-phase 2 ${GSD_WS:+--ws=${GSD_WS##* }}
```
