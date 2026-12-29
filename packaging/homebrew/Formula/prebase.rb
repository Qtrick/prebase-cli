class Prebase < Formula
  desc "Local-first codebase intelligence and interactive architecture graphs"
  homepage "https://github.com/Qtrick/prebase-cli"
  version "0.1.0"
  license "Apache-2.0"

  on_macos do
    on_arm do
      url "https://github.com/Qtrick/prebase-cli/releases/download/v0.1.0/prebase-macos-aarch64.tar.gz"
      sha256 "PENDING_SHA256_AARCH64_APPLE_DARWIN"
    end
    on_intel do
      url "https://github.com/Qtrick/prebase-cli/releases/download/v0.1.0/prebase-macos-x86_64.tar.gz"
      sha256 "PENDING_SHA256_X86_64_APPLE_DARWIN"
    end
  end

  on_linux do
    on_intel do
      url "https://github.com/Qtrick/prebase-cli/releases/download/v0.1.0/prebase-linux-x86_64.tar.gz"
      sha256 "PENDING_SHA256_X86_64_UNKNOWN_LINUX_GNU"
    end
  end

  def install
    bin.install "prebase"
    pkgshare.install "LICENSE", "NOTICE.md"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/prebase --version")
  end
end
