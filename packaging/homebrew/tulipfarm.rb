class Tulipfarm < Formula
  desc "One-command local and self-hosted launcher for TulipFarm"
  homepage "https://tulipfarm.ai"
  version "0.1.3"
  license "AGPL-3.0-only"

  on_macos do
    if Hardware::CPU.arm?
      url "https://github.com/TulipFarm/tulipfarm/releases/download/cli-v0.1.3/tulipfarm-aarch64-apple-darwin.tar.gz"
      sha256 "REPLACE_ON_RELEASE"
    else
      url "https://github.com/TulipFarm/tulipfarm/releases/download/cli-v0.1.3/tulipfarm-x86_64-apple-darwin.tar.gz"
      sha256 "REPLACE_ON_RELEASE"
    end
  end

  on_linux do
    if Hardware::CPU.arm?
      url "https://github.com/TulipFarm/tulipfarm/releases/download/cli-v0.1.3/tulipfarm-aarch64-unknown-linux-musl.tar.gz"
      sha256 "REPLACE_ON_RELEASE"
    else
      url "https://github.com/TulipFarm/tulipfarm/releases/download/cli-v0.1.3/tulipfarm-x86_64-unknown-linux-musl.tar.gz"
      sha256 "REPLACE_ON_RELEASE"
    end
  end

  def install
    bin.install "tulipfarm"
  end

  test do
    assert_match "TulipFarm CLI", shell_output("#{bin}/tulipfarm --help")
  end
end
