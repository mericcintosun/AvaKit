---
"create-avalanche-app": patch
---

Install the social login SDK (`@web3auth/modal`) only in the apps that offer social login. `icm-messenger`, `l1-launch` and `token-bridge` no longer get it, nor the `.npmrc` that npm 10 needs because of it: their installs are less than half the size.
