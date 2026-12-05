# Documents

SplitFill pools only public documents. Each file here is either synthetic or public with a licence that allows copying. Every real document was fetched on 2026-12-05 and checked against its source. A short title line was added at the top of each one so the market can label it. Nothing else in the quoted text was changed, except where a row below says so.

## Real public documents

These are the market samples. `just market-local` publishes them on a disposable Anvil chain.

| File | Source | Licence | Changes |
|---|---|---|---|
| `eip-3009.txt` | [ERC-3009: Transfer With Authorization](https://eips.ethereum.org/EIPS/eip-3009), the Abstract and the start of the Motivation, up to the sentence on non-sequential nonces, from [ERCS/erc-3009.md](https://github.com/ethereum/ERCs/blob/master/ERCS/erc-3009.md) | CC0. The file says "Copyright and related rights waived via CC0". | Markdown links reduced to their text. An editor's HTML comment in the Abstract removed. The Motivation stops before paragraphs that contain more editor comments. |
| `arxiv-2502.07776.txt` | Gu, Li, Kuditipudi, Liang, Hashimoto, "Auditing Prompt Caching in Language Model APIs", [arXiv:2502.07776v2](https://arxiv.org/abs/2502.07776), the abstract from the arXiv API | CC0. The [arXiv API terms](https://info.arxiv.org/help/api/tou.html) place descriptive metadata, including the abstract, under CC0 1.0. The paper itself is not included. | Title, authors and identifier lines added. |
| `gettysburg-address.txt` | Abraham Lincoln, the Gettysburg Address, Bliss copy, as transcribed on [Wikisource](https://en.wikisource.org/wiki/Gettysburg_Address_(Bliss_copy)) | Public domain (1863). Wikisource tags the page `pd-old`. | Title and date lines added. Line breaks from the transcription joined. |
| `bls-employment-situation-2026-11.txt` | U.S. Bureau of Labor Statistics, [The Employment Situation, November 2026](https://www.bls.gov/news.release/empsit.nr0.htm), news release USDL-26-1747, released December 4, 2026. The summary, the next paragraph, and the first two household survey paragraphs. | Public domain. BLS [states](https://www.bls.gov/opub/copyright-information.htm) that everything it publishes is in the public domain, except previously copyrighted photographs and illustrations, and asks for a citation. This file cites BLS. | Title and citation lines added. Hard line wraps joined into paragraphs. The current-release URL changes each month. BLS keeps past releases in its news release archive. |

The Gettysburg Address keeps its original em dashes. The project's no-em-dash rule applies to our own prose, not to quoted sources.

## Synthetic test fixtures

These are written for the test suite. They describe no real company or person.

| File | Used by |
|---|---|
| `filing.txt` | The single-pool gateway and the Base Sepolia demo pool ("Northwind Transit") |
| `market-alder.txt`, `market-vale.txt` | `bench/market_demo.py` in `just check` |

## Adding a document

Add only text that anyone may read and copy. Never add private, paywalled or personal content. Record the source, the licence and every change in the table above. Keep it small: the gateway accepts at most 256 KiB, and the live model has a 12,288-token context that must also hold the question and the answer.
