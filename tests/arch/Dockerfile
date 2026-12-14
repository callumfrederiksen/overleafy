# End-to-end test of the one-command install on a bare Arch Linux.
#
#   docker build --platform linux/amd64 -f tests/arch/Dockerfile -t overleafy-e2e .
#   docker run --rm -v "$PWD/tests/arch/out:/out" overleafy-e2e
#
# The image starts from archlinux with nothing but a sudo user, runs
# install.sh exactly as a user would, then smoke.sh launches the installed
# app under a headless cage and saves a screenshot to /out.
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
RUN OVERLEAFY_START=0 /home/student/overleafy/install.sh

# Only for the smoke test: screenshots and a D-Bus session.
RUN sudo pacman -S --noconfirm --needed grim dbus

CMD ["bash", "/home/student/overleafy/tests/arch/smoke.sh"]
