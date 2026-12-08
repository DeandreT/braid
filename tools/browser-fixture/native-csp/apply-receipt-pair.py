"""Apply the isolated fixture patch stack to pristine pinned inputs, once."""
import argparse
import hashlib
from pathlib import Path
import subprocess


def run(cwd, *args):
    return subprocess.check_output(args, cwd=cwd, text=True).strip()


def stages_for(chrome, driver, *, document_receipts=False, producer_journal=False):
    here = Path(__file__).resolve().parent
    chrome_patches = ["native-phase", "worker-lifecycle", "inspector-receipt",
                      "worker-transport", "document-birth", "browser-fence", "publication-veto"]
    driver_patches = ["driver-launch"]
    if document_receipts or producer_journal:
        chrome_patches.extend(["catalog-retirement-refusal", "lifecycle-ingress",
                               "catalog-receiver-lifecycle", "document-receipts", "ordinary-close"])
        driver_patches.append("driver-document-end")
    if producer_journal:
        chrome_patches.extend(["producer-journal", "producer-hosts", "producer-renderer",
                               "producer-handoffs", "producer-messages", "producer-worker-retirement",
                               "producer-response-readers"])
    stages = [(chrome, here / f"{name}.patch") for name in chrome_patches]
    stages.extend((driver, here / f"{name}.patch") for name in driver_patches)
    return stages


def apply_stages(stages):
    # Discover a partial stack before changing either checkout. Apply the
    # upstream file bytes consistently with or without a Windows Git config.
    for _, patch in stages:
        if not patch.is_file():
            raise FileNotFoundError(patch)
    git = ("git", "-c", "core.autocrlf=false", "apply")
    touched = []
    try:
        for cwd, patch in stages:
            run(cwd, *git, "--check", str(patch))
            run(cwd, *git, str(patch))
            touched.append((cwd, patch))
        for _, patch in stages:
            print(patch.name, hashlib.sha256(patch.read_bytes()).hexdigest())
    except BaseException:
        for cwd, patch in reversed(touched):
            run(cwd, *git, "--reverse", str(patch))
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("chromium", type=Path)
    parser.add_argument("playwright", type=Path)
    parser.add_argument("--document-receipts", action="store_true",
                        help="include catalog enrollment and original document shutdown transport")
    parser.add_argument("--producer-journal", action="store_true",
                        help="include original producer lifetimes, cross-process receipts and authenticated shutdown")
    args = parser.parse_args()
    chrome, driver = args.chromium.resolve(), args.playwright.resolve()
    revision = "2ea1b71af70d7fc5d41325dda8df37c1f98ac531"
    if (chrome / "build/util/LASTCHANGE").read_text().splitlines()[0] != (
        f"LASTCHANGE={revision}-refs/branch-heads/8090@{{#1}}"
    ):
        parser.error("wrong Chromium source revision")
    if run(driver, "git", "rev-parse", "HEAD") != "606ecd8b34bac100db32561b6278ffd76e5eb3cd":
        parser.error("wrong Playwright source revision")
    if run(driver, "git", "status", "--porcelain"):
        parser.error("expected pristine Playwright checkout")
    # Grant no provenance based on LASTCHANGE alone. Caller verifies the
    # release archive before extraction, as specified in the adjacent README.
    apply_stages(stages_for(chrome, driver, document_receipts=args.document_receipts,
                            producer_journal=args.producer_journal))


if __name__ == "__main__":
    main()
