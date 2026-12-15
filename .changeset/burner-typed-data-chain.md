---
"@avakit/core": patch
---

The temporary (burner) wallet now signs EIP-712 typed data, such as a token permit or a USDC payment, only for the chain it is on, the way it already signed transactions. Until now it signed typed data for any chain, mainnets included. Data whose domain names another chain is refused with nothing signed, and so is data that names no chain, because that signature would be valid on every chain: give the domain the `chainId` of the wallet's chain, or use a real wallet for a service that fixes its domain without one (Circle Gateway burn intents, for example). `personal_sign` messages have no field for a chain and are signed as before. The wallet also keeps its own copy of the chain definition, so an app that changes that object in place no longer moves the wallet to another chain, and C-Chain's id (43114) is recognized as a mainnet when a definition gives it as a string.
