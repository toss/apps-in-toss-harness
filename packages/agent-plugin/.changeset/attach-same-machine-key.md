---
"@apps-in-toss/agent-plugin": patch
---

실기기 디버깅용 디버그 번들은 디버거 세션이 도는 기기에서 같은 OS 사용자로 빌드해 올려야 붙는다는 제약을 `debug`·`test-on-device`·`inject` skill에 앞쪽에 적었다. CI·동료·다른 PC가 빌드한 번들은 키 불일치로 폰이 거부하며, `skipBundleCheck`로도 넘어가지 않는다.
