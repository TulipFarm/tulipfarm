class Tulipfarm < Formula
  desc "One-command local and self-hosted launcher for TulipFarm"
  homepage "https://tulipfarm.ai"
  url "https://registry.npmjs.org/@tulipfarm/cli/-/cli-0.1.0.tgz"
  sha256 "REPLACE_ON_RELEASE"
  license "AGPL-3.0-only"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec.glob("bin/*")
  end

  test do
    assert_match "TulipFarm CLI", shell_output("#{bin}/tulipfarm --help")
  end
end
