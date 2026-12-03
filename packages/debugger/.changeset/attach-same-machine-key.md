---
'@apps-in-toss/debugger': patch
---

`start_attach`가 같은 기기·같은 OS 사용자에서 빌드한 디버그 번들만 붙는다는 제약을 도구 설명과 서명 키 안내에 적었습니다. `skipBundleCheck`의 "다른 기기에서 올린 경우" 예시와 안내 문구는 뺐습니다. 이 옵션은 마지막 업로드의 debugger-client 버전 검사만 건너뛰고, CI·다른 PC·다른 사용자 계정의 번들은 키가 달라 폰이 거부합니다.
