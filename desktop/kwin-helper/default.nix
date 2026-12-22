# Cua's KWin target helper (github.com/trycua/cua, libs/cua-driver/kwin-target-helper, MIT):
# a KWin effect whose input gate lets Cua Driver's own input reach only the window it names.
# Built against <nixpkgs>' KWin, which must be the KWin that is running (install.sh checks).
# Installs lib/qt-6/plugins/kwin/effects/plugins/cua_kwin_target_helper.so; KWin finds it through
# ~/.nix-profile/lib/qt-6/plugins once the package is in the user profile.
{ pkgs ? import <nixpkgs> { } }:
let
  k = pkgs.kdePackages;
  rev = "9632ed49b33cca0180d7ee5705001ce113965c98";
in pkgs.stdenv.mkDerivation {
  pname = "cua-kwin-target-helper";
  version = "0-unstable-${builtins.substring 0 7 rev}";
  src = pkgs.fetchFromGitHub {
    owner = "trycua";
    repo = "cua";
    inherit rev;
    sparseCheckout = [ "libs/cua-driver/kwin-target-helper" ];
    hash = "sha256-5UPgeYSHU6BFQ9C4pGN0RaGaP5IMgCQRLO91cozqDFw=";
  };
  sourceRoot = "source/libs/cua-driver/kwin-target-helper";
  nativeBuildInputs = [ pkgs.cmake k.extra-cmake-modules pkgs.pkg-config ];
  buildInputs = [ k.kwin k.qtbase k.kcoreaddons pkgs.libepoxy ];
  dontWrapQtApps = true;
  cmakeFlags = [ "-DCMAKE_BUILD_TYPE=Release" ];
  # The project installs under lib/qt6/plugins; NixOS's Qt looks in lib/qt-6/plugins.
  postInstall = ''
    mkdir -p "$out/lib/qt-6"
    mv "$out/lib/qt6/plugins" "$out/lib/qt-6/plugins"
    rmdir "$out/lib/qt6"
    test -f "$out/lib/qt-6/plugins/kwin/effects/plugins/cua_kwin_target_helper.so"
  '';
  meta.license = pkgs.lib.licenses.mit;
}
