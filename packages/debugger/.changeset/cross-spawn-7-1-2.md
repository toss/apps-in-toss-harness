---
'@apps-in-toss/debugger': patch
---

번들되는 런타임 의존성 `cross-spawn`을 7.1.2로 올렸습니다. `@modelcontextprotocol/sdk`가 끌어오던 7.0.6은 GHSA-ghv9-86vm-4v8m(critical) 영향 범위여서, shrinkwrap과 릴리즈 tarball에 패치된 버전이 담기도록 고정했습니다.
