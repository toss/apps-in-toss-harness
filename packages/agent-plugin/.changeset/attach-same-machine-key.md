---
"@apps-in-toss/agent-plugin": patch
---

실기기 디버깅용 디버그 번들은 디버거 세션이 도는 기기에서 같은 OS 사용자로 빌드해 올려야 붙는다는 제약을 `debug`·`test-on-device`·`inject` skill 앞쪽에 적었다. CI·동료·다른 PC가 빌드한 번들은 키 불일치로 폰이 거부한다. 디버거의 `skipBundleCheck` 옵션이 없어져 `debug` skill의 관련 안내도 뺐다.
