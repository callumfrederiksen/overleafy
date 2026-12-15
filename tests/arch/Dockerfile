# End-to-end test of the one-command install on a bare Arch Linux.
#
#   docker build --platform linux/amd64 -f tests/arch/Dockerfile -t overleafy-e2e .
#   docker run --rm -v "$PWD/tests/arch/out:/out" overleafy-e2e
#
# The image starts from archlinux with nothing but a sudo user, runs
# install.sh exactly as a user would, then smoke.sh launches the installed
# app under a headless cage (the session) and Xvfb (for a screenshot,
# since cage's software renderer cannot show WebKit without a GPU).
FROM archlinux:latest

# pacman's download sandbox fails under amd64 emulation (Apple Silicon);
# disabling it only affects this test image.
RUN sed -i '/^\[options\]/a DisableSandbox' /etc/pacman.conf

RUN pacman -Syu --noconfirm --needed sudo \
 && useradd -m -G wheel student \
 && echo '%wheel ALL=(ALL:ALL) NOPASSWD: ALL' > /etc/sudoers.d/wheel

USER student
WORKDIR /home/student
COPY --chown=student:student . /home/student/overleafy

# The one command. No systemd in a container, so it does not start greetd.
# --build-arg OVERLEAFY_TEX=standard skips 2.5 GB of TeX Live for a quicker run.
ARG OVERLEAFY_TEX=
RUN OVERLEAFY_START=0 OVERLEAFY_TEX=$OVERLEAFY_TEX /home/student/overleafy/install.sh

# Only for the smoke test: a virtual X server, screenshots, D-Bus.
RUN sudo pacman -S --noconfirm --needed xorg-server-xvfb imagemagick dbus

CMD ["bash", "/home/student/overleafy/tests/arch/smoke.sh"]
