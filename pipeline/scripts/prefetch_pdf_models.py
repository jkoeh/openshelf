"""Install only Docling's layout and accurate table models before offline use."""

import hashlib
import os
from pathlib import Path
import shutil
import tempfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[2]
MODELS = {
    ("docling-layout-heron", "8f39ad3c0b4c58e9c2d2c84a38465abf757272d8"): {
        "config.json": "fdea30805ce2f5666b147fca941dcdd27ad468e27d6ed21902207d3da056a97d",
        "preprocessor_config.json": "cd38cd59999e7a95d68e487fbe5132df3d4e5c32a0836add57e6126ba0c4eaf1",
        "model.safetensors": "00333a43451945aaf89db8ca9c0a17e75d1537c17db60fdb91aa95f4c7929e0c",
    },
    ("docling-models", "v2.3.0"): {
        "model_artifacts/tableformer/accurate/tm_config.json":
            "984e122ceb8ccf84d84c9d2882f6f2302a44b4f1e577babd6289892c36f3cffd",
        "model_artifacts/tableformer/accurate/tableformer_accurate.safetensors":
            "2a7d6c924b3cd12fb99a09280ca9c33a89c5d60b93253617d2e088c1a40374d9",
    },
}


def matches(path, expected):
    if not path.is_file():
        return False
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest() == expected


def main():
    cache = Path(os.getenv("OPENSHELF_DOCLING_MODELS") or ROOT / ".venv-pdf" / "models")
    for (repo, revision), files in MODELS.items():
        for name, digest in files.items():
            path = cache / ("docling-project--" + repo) / name
            if not matches(path, digest):
                path.parent.mkdir(exist_ok=True, parents=True)
                url = f"https://huggingface.co/docling-project/{repo}/resolve/{revision}/{name}"
                with tempfile.TemporaryDirectory(dir=path.parent) as folder:
                    pending = Path(folder) / path.name
                    with urlopen(url, timeout=120) as response, pending.open("wb") as f:
                        shutil.copyfileobj(response, f)
                    if not matches(pending, digest):
                        raise ValueError(f"Unexpected model digest for {name}")
                    pending.replace(path)
            print(f"Verified {name}")


if __name__ == "__main__":
    main()
