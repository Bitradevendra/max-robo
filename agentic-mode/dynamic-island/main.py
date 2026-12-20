import sys
import os
import time
import psutil
import winreg
import ctypes
import datetime
import math

os.environ.setdefault("QT_OPENGL", "software")

import qtawesome as qta
from PyQt6.QtCore import Qt, QTimer, QRect, QRectF, QPropertyAnimation, QEasingCurve, QPoint, QParallelAnimationGroup, QPointF, pyqtProperty, pyqtSignal
from PyQt6.QtGui import (QCursor, QPainter, QColor, QBrush, QPaintEvent,
                         QLinearGradient, QRadialGradient, QConicalGradient, QAction, QPen, QPainterPath, QRegion, QPixmap,
                         QKeySequence, QShortcut)
import json
import webbrowser
import subprocess

from app_styles import get_stylesheet
from brain_client import BrainClient
from perf_monitor import PerfMonitor
from media_monitor import MediaMonitor
from event_monitor import KeyLockMonitor
from notification_monitor import NotificationMonitor
from weather_monitor import WeatherMonitor
from PyQt6.QtWidgets import (QApplication, QWidget, QVBoxLayout, QHBoxLayout, 
                             QLabel, QMenu, QPushButton, QGraphicsOpacityEffect, 
                             QGridLayout, QFrame, QProgressBar, QInputDialog,
                             QDialog, QLineEdit, QListWidget, QListWidgetItem,
                             QComboBox, QScrollArea)

               
DWMWA_SYSTEMBACKDROP_TYPE = 38
DWMWA_WINDOW_CORNER_PREFERENCE = 33
DWMSBT_DISABLE = 1
DWMWCP_ROUND = 2

DEFAULT_TASKS = [
    {"name": "Project Sync", "category": "Work", "color": "#00A0FF", "time": "2:00 PM"},
    {"name": "Gym Session", "category": "Health", "color": "#00FF80", "time": "5:30 PM"},
    {"name": "Dinner with Family", "category": "Personal", "color": "#FF5050", "time": "8:00 PM"}
]

class ControlBall(QPushButton):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.setObjectName("ControlBall")
        self.setFixedSize(40, 40)
        self._ball_scale = 1.0
        self.action_cmd = None
        self.clicked.connect(self.execute_action)
        self._opacity_effect = QGraphicsOpacityEffect(self)
        self.setGraphicsEffect(self._opacity_effect)
        self._opacity_effect.setOpacity(0.0)
        
    @pyqtProperty(float)
    def ball_scale(self): return self._ball_scale
    @ball_scale.setter
    def ball_scale(self, val):
        self._ball_scale = val
        self.update()

    def paintEvent(self, event):
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        if self._ball_scale != 1.0:
            painter.translate(self.width()/2, self.height()/2)
            painter.scale(self._ball_scale, self._ball_scale)
            painter.translate(-self.width()/2, -self.height()/2)
        super().paintEvent(event)
        
    def execute_action(self):
        if self.action_cmd:
            if isinstance(self.action_cmd, str) and self.action_cmd.startswith("http"):
                webbrowser.open(self.action_cmd)
            else:
                try: subprocess.Popen(self.action_cmd, shell=True)
                except: pass

    def animate_to(self, pos, opacity, scale=1.0, duration=600, delay=0):
        if hasattr(self, "_current_anim"):
            self._current_anim.stop()
        
        self._current_anim = QParallelAnimationGroup(self)
        
                            
        p_anim = QPropertyAnimation(self, b"pos")
        p_anim.setDuration(duration)
        p_anim.setEasingCurve(QEasingCurve.Type.OutBack if opacity > 0 else QEasingCurve.Type.OutExpo)
        p_anim.setEndValue(pos)
        
                           
        o_anim = QPropertyAnimation(self._opacity_effect, b"opacity")
        o_anim.setDuration(duration)
        o_anim.setEndValue(opacity)

                         
        s_anim = QPropertyAnimation(self, b"ball_scale")
        s_anim.setDuration(duration)
        s_anim.setEasingCurve(QEasingCurve.Type.OutBack)
        s_anim.setEndValue(scale)
        
        self._current_anim.addAnimation(p_anim)
        self._current_anim.addAnimation(o_anim)
        self._current_anim.addAnimation(s_anim)
        
        if delay > 0:
            QTimer.singleShot(delay, Qt.TimerType.CoarseTimer, self._current_anim.start)
        else:
            self._current_anim.start()

# TaskEditorDialog class removed since we are integrating it directly into the island.


class LoboEyesWidget(QWidget):
    """Compact expressive LOBO robot eyes rendered inside the Dynamic Island pill."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self._state = "IDLE"
        self._phase = 0.0
        self.setFixedSize(30, 18)
        self.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)

    def set_state(self, state: str) -> None:
        normalized = (state or "IDLE").upper()
        if self._state != normalized:
            self._state = normalized
            self.update()

    def set_phase(self, phase: float) -> None:
        self._phase = phase
        self.update()

    def paintEvent(self, event):
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)

        t = self._phase * 2.0 * math.pi
        state = self._state

        if state == "WAITING_2FA":
            flash = 0.5 + 0.5 * math.sin(t * 4.0)
            color = QColor("#ef4444") if flash > 0.5 else QColor("#f59e0b")
        elif state in ("THINKING", "TOOL_CALL"):
            color = QColor("#f59e0b")
        elif state == "SPEAKING":
            color = QColor("#22c55e")
        elif state == "HAPPY":
            color = QColor("#4ade80")
        else:
            color = QColor("#38bdf8")

        if state == "HAPPY":
            painter.setBrush(Qt.BrushStyle.NoBrush)
            painter.setPen(QPen(color, 2.2, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
            for cx in (8, 22):
                painter.drawArc(QRectF(cx - 4, 6, 8, 7), 15 * 16, 150 * 16)
            return

        # Natural blink every cycle except when urgently alerting
        blink = 1.0
        if state not in ("WAITING_2FA", "LISTENING") and self._phase > 0.94:
            blink = max(0.18, abs(math.cos((self._phase - 0.94) / 0.06 * math.pi)))

        ew, eh = 8.5, 11.0 * blink
        gaze_x = 0.0
        if state in ("THINKING", "TOOL_CALL"):
            eh = 6.5
            gaze_x = math.sin(t * 2.0) * 1.8
        elif state == "LISTENING":
            pulse = 1.0 + 0.14 * math.sin(t * 3.0)
            ew = 9.0 * pulse
            eh = 12.0 * pulse
        elif state == "SPEAKING":
            eh = 8.0 + 3.5 * abs(math.sin(t * 4.0))
        elif state == "WAITING_2FA":
            ew, eh = 10.0, 12.5

        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(QBrush(color))
        for cx in (8.0, 22.0):
            rect = QRectF(cx - ew / 2.0 + gaze_x, 9.0 - eh / 2.0, ew, eh)
            painter.drawRoundedRect(rect, min(3.5, eh / 2.0), min(3.5, eh / 2.0))
            if eh > 6.0:
                painter.setBrush(QBrush(QColor(255, 255, 255, 210)))
                painter.drawEllipse(QPointF(cx + 1.5 + gaze_x, 9.0 - eh * 0.18), 1.2, 1.2)
                painter.setBrush(QBrush(color))


class _PillActionButton(QPushButton):
    """Clickable button that cancels pending hover expansion and accepts press events."""

    def __init__(self, *args, on_press_cancel=None, **kwargs):
        super().__init__(*args, **kwargs)
        self._on_press_cancel = on_press_cancel
        self.setCursor(Qt.CursorShape.PointingHandCursor)

    def mousePressEvent(self, event):
        if self._on_press_cancel is not None:
            self._on_press_cancel()
        super().mousePressEvent(event)
        event.accept()


class DynamicIsland(QWidget):
    voice_hotkey_signal = pyqtSignal()

    def __init__(self):
        super().__init__()
        
                                                                        
        self.setWindowFlags(Qt.WindowType.FramelessWindowHint | 
                            Qt.WindowType.WindowStaysOnTopHint | 
                            Qt.WindowType.Tool)
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_NoSystemBackground)
        
        self.compatibility_mode = False
        
        self.accent_color = self.get_windows_accent_color()
        self.album_accent_color = QColor(0, 0, 0)
        self.gradient_phase = 0.0
        self.animation_style = "Fluid Blobs"
        self.island_style = "Default"
        self.island_remote_cfg = {
            "enabled": True,
            "always_on_top": True,
            "click_through_idle": True,
            "position": "top-center",
            "size_preset": "normal",
            "top_margin_px": 10,
            "corner_radius": 20,
            "opacity": 0.96,
            "accent_color": self.accent_color,
            "glow_border": True,
            "show_mini_face": True,
            "auto_collapse_sec": 3.0,
            "hover_to_expand": True,
            "show_voice_transcript": True,
            "show_media_pill": True,
            "show_2fa_buttons": True,
        }
        self._size_scale = 1.0
        
        self.setObjectName("IslandWidget")
        self.setStyleSheet(get_stylesheet(self.accent_color))
        
        self.last_power_plugged = psutil.sensors_battery().power_plugged if psutil.sensors_battery() else False
        
                                                         
        self._island_w = 180
        self._island_h = 40
        self.island_w_anim = QPropertyAnimation(self, b"island_w")
        self.island_h_anim = QPropertyAnimation(self, b"island_h")
        for anim in [self.island_w_anim, self.island_h_anim]:
            anim.setDuration(850); anim.setEasingCurve(QEasingCurve.Type.OutExpo)
            
        self.shine_phase = -1.0
        self.shine_anim = QPropertyAnimation(self, b"shine_phase")
        self.shine_anim.setDuration(1800)
        self.shine_anim.setEasingCurve(QEasingCurve.Type.OutQuad)
        
        self.charging_phase = 0.0
        self.charging_anim = QPropertyAnimation(self, b"charging_phase")
        self.charging_anim.setDuration(3000)
        self.charging_anim.setEasingCurve(QEasingCurve.Type.InOutSine)
        
        self.is_dialog_open = False
        self.is_editing_tasks = False
        
        self._weather_bg_opacity = 0.0
        self.weather_bg_anim = QPropertyAnimation(self, b"weather_bg_opacity")
        self.weather_bg_anim.setDuration(1200)
        self.weather_bg_anim.setEasingCurve(QEasingCurve.Type.InOutSine)
        
        self.weather_bg_phase = 0.0
        
        self._perf_bg_opacity = 0.0
        self.perf_bg_anim = QPropertyAnimation(self, b"perf_bg_opacity")
        self.perf_bg_anim.setDuration(1200)
        self.perf_bg_anim.setEasingCurve(QEasingCurve.Type.InOutSine)

        self._calendar_bg_opacity = 0.0
        self.calendar_bg_anim = QPropertyAnimation(self, b"calendar_bg_opacity")
        self.calendar_bg_anim.setDuration(1200)
        self.calendar_bg_anim.setEasingCurve(QEasingCurve.Type.InOutSine)

        self._month_bg_opacity = 0.0
        self.month_bg_anim = QPropertyAnimation(self, b"month_bg_opacity")
        self.month_bg_anim.setDuration(1200)
        self.month_bg_anim.setEasingCurve(QEasingCurve.Type.InOutSine)

        self.power_timer = QTimer(self)
        self.power_timer.setTimerType(Qt.TimerType.CoarseTimer)
        self.power_timer.timeout.connect(self.check_power_status)
        self.power_timer.start(2000)
        
                              
        self.IDLE_W, self.IDLE_H = 216, 40
        self.EXP_W, self.EXP_H = 340, 100
        self.PERF_W, self.PERF_H = 360, 180
        self.MUSIC_W, self.MUSIC_H = 420, 118
        self.NOTIFY_W, self.NOTIFY_H = 380, 40
        self.WEATHER_W, self.WEATHER_H = 360, 160
        self.CALENDAR_W, self.CALENDAR_H = 420, 165
        self.MONTH_W, self.MONTH_H = 360, 140
        self.EDIT_W, self.EDIT_H = 540, 520
        self.LOBO_IDLE_W = 224
        self.LOBO_MEDIA_COMPACT_W = 320
        self.LOBO_W, self.LOBO_H = 390, 44
        self.DASH_W = 440
        self.WIDE_W = 1200

        self.is_charging = False

        self.current_state = "Idle"
        self.brain_connected = False
        self.lobo_state = "IDLE"
        self.lobo_detail = "Ready"
        self.lobo_last_reply = ""
        self.lobo_last_transcript = ""
        self.lobo_challenge = None
        self._last_voice_trigger_ts = 0.0
        self._hotkey_listener = None
        self.media_state = "Idle"
        self.media_title, self.media_artist = "", ""
        self.media_position = 0.0
        self.media_duration = 0.0
        self.media_playing = False
        self._media_marquee_idx = 0
        self.sys_cpu = 0
        self.sys_ram = 0
        self.sys_disk = 0
        self.features = ["lobo", "media", "weather", "calendar", "month", "basics", "perf"]
        self.current_feature_index = 0
        self.showing_lyrics = False
        self.media_lyric_text = ""
        self.LYRIC_W = 640
        
                            
        self.basic_controls_index = 0
        self.basic_controls_items = [
            {"name": "Shutdown", "icon": "mdi.power", "cmd": "shutdown /s /t 0"},
            {"name": "Restart", "icon": "mdi.refresh", "cmd": "shutdown /r /t 0"},
            {"name": "Sleep", "icon": "mdi.sleep", "cmd": "rundll32.exe powrprof.dll,SetSuspendState 0,1,0"},
            {"name": "File Explorer", "icon": "mdi.folder-outline", "cmd": "explorer ."},
            {"name": "Settings", "icon": "mdi.cog-outline", "cmd": "start ms-settings:"},
            {"name": "Task Manager", "icon": "mdi.chart-bubble", "cmd": "taskmgr"},
            {"name": "Chrome", "icon": "mdi.google-chrome", "cmd": "start chrome"},
            {"name": "YouTube", "icon": "mdi.youtube", "cmd": "https://www.youtube.com"},
            {"name": "CMD", "icon": "mdi.console", "cmd": "start cmd"}
        ]
        self.control_balls = []
        
                                  
        self.event_title, self.event_text = "", ""
        self.revert_timer = QTimer(self); self.revert_timer.setTimerType(Qt.TimerType.CoarseTimer); self.revert_timer.setSingleShot(True); self.revert_timer.timeout.connect(lambda: self.change_state("Idle"))
        self.hover_delay_timer = QTimer(self)
        self.hover_delay_timer.setSingleShot(True)
        self.hover_delay_timer.timeout.connect(self._on_hover_delay_elapsed)

        self.load_settings()
        self.setup_monitors()
        self.init_ui()
        self.setup_autostart()
        self.voice_hotkey_signal.connect(self.trigger_lobo_voice)
        self._start_global_hotkey()
        self._voice_shortcut = QShortcut(QKeySequence("Ctrl+Shift+L"), self)
        self._voice_shortcut.activated.connect(self.trigger_lobo_voice)
        if hasattr(self, "brain_client"):
            self.brain_client.start()
        
        self.master_timer = QTimer(self); self.master_timer.setTimerType(Qt.TimerType.CoarseTimer); self.master_timer.timeout.connect(self.update_content); self.master_timer.start(1000)
        self.anim_timer = QTimer(self); self.anim_timer.timeout.connect(self.update_animation); self.anim_timer.start(16)
        self.hit_timer = QTimer(self); self.hit_timer.timeout.connect(self.check_mouse_position); self.hit_timer.start(25)
        
                                                                            
        self.setFixedSize(1200, 700); self.recenter_window()
        
        self.anim_group = QParallelAnimationGroup()
        self.opacity_anim = QPropertyAnimation(self.content_opacity, b"opacity"); self.opacity_anim.setDuration(850); self.opacity_anim.setEasingCurve(QEasingCurve.Type.InOutSine)
        self.content_pos_anim = QPropertyAnimation(self.content_container, b"pos"); self.content_pos_anim.setDuration(850); self.content_pos_anim.setEasingCurve(QEasingCurve.Type.OutExpo)
        
        self.anim_group.addAnimation(self.island_w_anim); self.anim_group.addAnimation(self.island_h_anim)
        self.anim_group.addAnimation(self.opacity_anim); self.anim_group.addAnimation(self.content_pos_anim)

    @pyqtProperty(float)
    def weather_bg_opacity(self): return self._weather_bg_opacity
    @weather_bg_opacity.setter
    def weather_bg_opacity(self, val): self._weather_bg_opacity = val; self.update()

    @pyqtProperty(float)
    def perf_bg_opacity(self): return self._perf_bg_opacity
    @perf_bg_opacity.setter
    def perf_bg_opacity(self, val): self._perf_bg_opacity = val; self.update()

    @pyqtProperty(float)
    def calendar_bg_opacity(self): return self._calendar_bg_opacity
    @calendar_bg_opacity.setter
    def calendar_bg_opacity(self, val): self._calendar_bg_opacity = val; self.update()

    @pyqtProperty(float)
    def month_bg_opacity(self): return self._month_bg_opacity
    @month_bg_opacity.setter
    def month_bg_opacity(self, val): self._month_bg_opacity = val; self.update()

    def load_settings(self):
        if getattr(sys, 'frozen', False):
            base_path = os.path.dirname(sys.executable)
        else:
            base_path = os.path.dirname(os.path.abspath(__file__))
            
        self.config_path = os.path.join(base_path, "config.json")
        
        if os.path.exists(self.config_path):
            try:
                with open(self.config_path, "r") as f:
                    self.settings = json.load(f)
            except:
                self.settings = {"location": "Varanasi, India", "lat": 25.3333, "lon": 83.0, "compatibility_mode": False, "tasks": DEFAULT_TASKS}
        else:
            self.settings = {"location": "Varanasi, India", "lat": 25.3333, "lon": 83.0, "compatibility_mode": False, "tasks": DEFAULT_TASKS}
        
        if "tasks" not in self.settings:
            self.settings["tasks"] = DEFAULT_TASKS
        
        self.compatibility_mode = self.settings.get("compatibility_mode", False)
        self.island_style = self.settings.get("island_style", "Default")
        self.animation_style = self.settings.get("animation_style", "Fluid Blobs")
        
        if hasattr(self, 'weather_monitor'):
            self.weather_monitor.city = self.settings.get("location", "Varanasi, India")
            self.weather_monitor.lat = self.settings.get("lat", 25.3333)
            self.weather_monitor.lon = self.settings.get("lon", 83.0)
            self.weather_monitor.refresh()

    def save_settings(self):
        self.settings["location"] = self.weather_monitor.city
        self.settings["lat"] = self.weather_monitor.lat
        self.settings["lon"] = self.weather_monitor.lon
        self.settings["compatibility_mode"] = self.compatibility_mode
        self.settings["island_style"] = self.island_style
        self.settings["animation_style"] = self.animation_style
        # self.settings["tasks"] is updated directly by the task editor or elsewhere
        with open(self.config_path, "w") as f:
            json.dump(self.settings, f, indent=4)

    def change_location_dialog(self):
        city, ok = QInputDialog.getText(self, "Change Location", "Enter City Name:", text=self.weather_monitor.city)
        if ok and city:
            success, msg = self.weather_monitor.set_location(city)
            if success:
                self.save_settings()
                self.show_notification("Weather", "Location Updated", f"Now showing weather for {msg}")
            else:
                self.show_notification("Weather", "Error", f"Could not find location: {city}")

    def get_current_radius(self):
        cfg_rad = float(self.island_remote_cfg.get("corner_radius", 20))
        if self.island_style == "Notch Nook":
            return min(self._island_h / 2.0, min(cfg_rad, 24.0))
        return min(self._island_h / 2.0, max(4.0, cfg_rad))

    @pyqtProperty(int)
    def island_w(self): return self._island_w
    @island_w.setter
    def island_w(self, val): 
        self._island_w = val
        self.update_island_geometry(self.get_island_rect(), self.get_current_radius())
        self.update()

    @pyqtProperty(int)
    def island_h(self): return self._island_h
    @island_h.setter
    def island_h(self, val): 
        self._island_h = val
        self.update_island_geometry(self.get_island_rect(), self.get_current_radius())
        self.update()

    def build_notch_path(self, rect):
        radius = self.get_current_radius()
        scoop = min(radius * 1.4, 25.0)
        path = QPainterPath()
        path.moveTo(rect.left() - scoop, rect.top())
        path.cubicTo(
            rect.left() - scoop * 0.05, rect.top(),
            rect.left(), rect.top() + scoop * 0.05,
            rect.left(), rect.top() + scoop
        )
        path.lineTo(rect.left(), rect.bottom() - radius)
        path.quadTo(rect.left(), rect.bottom(), rect.left() + radius, rect.bottom())
        path.lineTo(rect.right() - radius, rect.bottom())
        path.quadTo(rect.right(), rect.bottom(), rect.right(), rect.bottom() - radius)
        path.lineTo(rect.right(), rect.top() + scoop)
        path.cubicTo(
            rect.right(), rect.top() + scoop * 0.05,
            rect.right() + scoop * 0.05, rect.top(),
            rect.right() + scoop, rect.top()
        )
        path.lineTo(rect.left() - scoop, rect.top())
        path.closeSubpath()
        return path

    def _draw_shape(self, painter, rect, radius):
        if self.island_style == "Notch Nook":
            painter.drawPath(self.build_notch_path(rect))
        else:
            painter.drawRoundedRect(rect, radius, radius)

    def paintEvent(self, a0: QPaintEvent):
        painter = QPainter(self); painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        rect = self.get_island_rect()
        p_rect = rect.adjusted(1, 1, -1, -1)
        radius = self.get_current_radius()
        is_notch = self.island_style == "Notch Nook"

        if self.charging_phase > 0.0:
            self.paint_charging_ears(painter, rect, radius)
        
        painter.setPen(Qt.PenStyle.NoPen)

        if is_notch:
            notch_path = self.build_notch_path(rect)
            for i in range(5):
                painter.setBrush(QColor(0, 0, 0, 15 - i*3))
                shadow_rect = rect.adjusted(i, 0, -i, -i)
                painter.drawPath(self.build_notch_path(shadow_rect))
            painter.setBrush(QBrush(QColor(0, 0, 0)))
            painter.drawPath(notch_path)
        else:
            for i in range(5): 
                painter.setBrush(QColor(0, 0, 0, 15 - i*3))
                painter.drawRoundedRect(rect.adjusted(i, i, -i, -i), radius, radius)
            painter.setBrush(QBrush(QColor(0, 0, 0))); painter.drawRoundedRect(rect, radius, radius)

        if self._weather_bg_opacity > 0.0:
            self.paint_weather_bg(painter, rect, radius)
        if self._perf_bg_opacity > 0.0:
            self.paint_perf_bg(painter, rect, radius)
        if self._calendar_bg_opacity > 0.0:
            self.paint_calendar_bg(painter, rect, radius)
        if self._month_bg_opacity > 0.0:
            self.paint_month_bg(painter, rect, radius)
            
        clip_path = QPainterPath()
        if is_notch:
            clip_path = self.build_notch_path(rect)
        else:
            clip_path.addRoundedRect(QRectF(rect), radius, radius)
        painter.setClipPath(clip_path)

        can_anim = (self.current_state in ("Hover", "Notify") and self.features[self.current_feature_index] == "media") or\
                   (self.current_state == "Idle" and self.features[self.current_feature_index] == "media" and self.media_state in ("Playing", "Paused"))

        if self.lobo_state in ("WAITING_2FA", "WAITING_PASSKEY"):
            pulse = 0.5 + 0.5 * math.sin(self.gradient_phase * 8.0 * math.pi)
            warn_grad = QLinearGradient(rect.topLeft(), rect.bottomRight())
            if self.lobo_state == "WAITING_PASSKEY":
                warn_grad.setColorAt(0.0, QColor(120, 53, 15, int(130 + 50 * pulse)))
                warn_grad.setColorAt(1.0, QColor(30, 58, 138, int(110 + 50 * pulse)))
                border_color = QColor("#f59e0b") if pulse > 0.45 else QColor("#38bdf8")
            else:
                warn_grad.setColorAt(0.0, QColor(127, 29, 29, int(130 + 60 * pulse)))
                warn_grad.setColorAt(1.0, QColor(146, 64, 14, int(110 + 50 * pulse)))
                border_color = QColor("#ef4444") if pulse > 0.45 else QColor("#f59e0b")
            painter.setBrush(warn_grad)
            painter.setPen(Qt.PenStyle.NoPen)
            self._draw_shape(painter, rect, radius)
            painter.setBrush(Qt.BrushStyle.NoBrush)
            painter.setPen(QPen(border_color, 2.2))
            self._draw_shape(painter, p_rect, radius)
        elif can_anim:
            if self.animation_style == "Glow Sweep": self.paint_glow_sweep(painter, rect, radius)
            elif self.animation_style == "Fluid Blobs": self.paint_fluid_blobs(painter, rect, radius)
            elif self.animation_style == "Neon Border": self.paint_neon_border(painter, rect, radius)
        elif self.current_state == "Idle" and self.lobo_state in ("LISTENING", "THINKING", "TOOL_CALL", "SPEAKING"):
            if self.island_remote_cfg.get("glow_border", True):
                state_colors = {
                    "LISTENING": QColor(self.accent_color),
                    "THINKING": QColor("#f59e0b"),
                    "TOOL_CALL": QColor("#f59e0b"),
                    "SPEAKING": QColor("#22c55e"),
                }
                accent = state_colors.get(self.lobo_state, QColor(self.accent_color))
                painter.setBrush(Qt.BrushStyle.NoBrush)
                painter.setPen(QPen(accent, 1.8))
                self._draw_shape(painter, p_rect, radius)
        elif self.current_state == "Hover" and self.features[self.current_feature_index] == "lobo":
            if self.island_remote_cfg.get("glow_border", True):
                c = QColor(self.accent_color)
                c.setAlpha(115)
                painter.setBrush(Qt.BrushStyle.NoBrush)
                painter.setPen(QPen(c, 1.5))
                self._draw_shape(painter, p_rect, radius)
        elif self.current_state == "Idle" and self.lobo_state == "IDLE" and self._is_playing_media():
            if self.island_remote_cfg.get("glow_border", True):
                painter.setBrush(Qt.BrushStyle.NoBrush)
                painter.setPen(QPen(QColor(34, 197, 94, 110), 1.4))
                self._draw_shape(painter, p_rect, radius)
        else:
            if not is_notch and self.island_remote_cfg.get("glow_border", True):
                c = QColor(self.accent_color)
                c.setAlpha(55)
                painter.setBrush(Qt.BrushStyle.NoBrush); painter.setPen(QPen(c, 1.2))
                painter.drawRoundedRect(p_rect, radius, radius)

        if self.shine_phase > 0.0 and self.shine_phase < 1.0:
            self.paint_shine_sweep(painter, rect, radius)
        
        painter.setClipping(False)                   
                                     

    def paint_shine_sweep(self, painter, rect, radius):
        import math
        painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_Screen)
        
                                                               
        p = self.shine_phase
        if p <= 0 or p >= 1.0: return
        
                                                    
        opacity = math.sin(p * math.pi)
        
        start_x = 35
        max_reach = rect.width() * 1.5
        current_expansion = max_reach * p
        base_alpha = int(220 * math.sin(p * math.pi))
        for i in range(2):
            jitter_x = 0; jitter_y = 0
            W = current_expansion * (0.6 + i * 0.1)
            h = rect.height()
            target_x = start_x + (current_expansion * 0.4) + jitter_x
            target_y = (h / 2) + jitter_y
            painter.save()
            painter.translate(target_x, target_y)
            painter.scale(2.5, 0.8) 
            grad = QRadialGradient(QPointF(0, 0), W / 2)
            alpha = int(base_alpha * (1.0 - i * 0.3))
            grad.setColorAt(0.0, QColor(255, 255, 255, alpha))
            grad.setColorAt(0.3, QColor(0, 160, 255, int(alpha * 0.6)))
            grad.setColorAt(0.6, QColor(90, 0, 255, int(alpha * 0.15)))
            grad.setColorAt(1.0, QColor(0, 0, 0, 0))
            painter.setBrush(grad); painter.setPen(Qt.PenStyle.NoPen)
            painter.drawEllipse(QPointF(0, 0), W / 2, W / 2)
            painter.restore()
        painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_SourceOver)

    def paint_glow_sweep(self, painter, rect, radius):
        from PyQt6.QtGui import QTransform
        glow = QColor(self.album_accent_color); glow.setAlpha(120)
        gradient = QLinearGradient(0, 0, rect.width(), 0); gradient.setSpread(QLinearGradient.Spread.RepeatSpread)
        gradient.setColorAt(0.0, Qt.GlobalColor.transparent); gradient.setColorAt(0.5, glow); gradient.setColorAt(1.0, Qt.GlobalColor.transparent)
        brush = QBrush(gradient); transform = QTransform(); transform.translate(self.gradient_phase * rect.width() * 2, 0); brush.setTransform(transform)
        painter.setBrush(brush); self._draw_shape(painter, rect, radius)

    def paint_fluid_blobs(self, painter, rect, radius):
        painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_Screen)
        glow_color = QColor(self.album_accent_color); glow_color.setAlpha(100); p = self.gradient_phase * 2 * math.pi
        x1, y1 = rect.width() * (0.2 + 0.15 * math.sin(p)), rect.height() * (0.5 + 0.25 * math.cos(p))
        g1 = QRadialGradient(x1, y1, rect.width() * 0.45); g1.setColorAt(0, glow_color); g1.setColorAt(1, Qt.GlobalColor.transparent)
        painter.setBrush(g1); self._draw_shape(painter, rect, radius)
        x2, y2 = rect.width() * (0.8 + 0.15 * math.cos(p * 0.7)), rect.height() * (0.5 + 0.25 * math.sin(p * 1.2))
        g2 = QRadialGradient(x2, y2, rect.width() * 0.35); g2.setColorAt(0, QColor(glow_color).lighter(125)); g2.setColorAt(1, Qt.GlobalColor.transparent)
        painter.setBrush(g2); self._draw_shape(painter, rect, radius)
        painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_SourceOver)

    def paint_neon_border(self, painter, rect, radius):
        conical = QConicalGradient(QPointF(rect.center()), self.gradient_phase * 360)
        for i, c in enumerate(["#F00", "#FF0", "#0F0", "#0FF", "#00F", "#F0F", "#F00"]): conical.setColorAt(i/6.0, QColor(c))
        painter.setBrush(Qt.BrushStyle.NoBrush); painter.setPen(QPen(QBrush(conical), 2.2))
        if self.island_style == "Notch Nook":
            border = QPainterPath()
            r = radius; sc = min(r * 1.4, 25.0); pr = rect.adjusted(1,1,-1,-1)
            border.moveTo(pr.left() - sc, pr.top())
            border.cubicTo(pr.left() - sc * 0.05, pr.top(), pr.left(), pr.top() + sc * 0.05, pr.left(), pr.top() + sc)
            border.lineTo(pr.left(), pr.bottom() - r)
            border.quadTo(pr.left(), pr.bottom(), pr.left() + r, pr.bottom())
            border.lineTo(pr.right() - r, pr.bottom())
            border.quadTo(pr.right(), pr.bottom(), pr.right(), pr.bottom() - r)
            border.lineTo(pr.right(), pr.top() + sc)
            border.cubicTo(pr.right(), pr.top() + sc * 0.05, pr.right() + sc * 0.05, pr.top(), pr.right() + sc, pr.top())
            painter.drawPath(border)
        else:
            painter.drawRoundedRect(rect.adjusted(1,1,-1,-1), radius, radius)

    def update_animation(self):
        self.gradient_phase = (self.gradient_phase + 0.005) % 1.0
        self.weather_bg_phase = (self.weather_bg_phase + 0.003) % 1.0
        if hasattr(self, "lobo_eyes") and self.lobo_eyes.isVisible():
            self.lobo_eyes.set_phase(self.gradient_phase)
        if self.current_state in ("Hover", "Notify") or self.media_state in ("Playing", "Paused") or\
           self.lobo_state != "IDLE" or\
           self._weather_bg_opacity > 0.0 or self._perf_bg_opacity > 0.0 or\
           self._calendar_bg_opacity > 0.0 or self._month_bg_opacity > 0.0: 
            self.update()

    def get_windows_accent_color(self):
        try:
            key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\DWM")
            v, _ = winreg.QueryValueEx(key, "ColorizationColor"); winreg.CloseKey(key); return f"#{(v & 0xFFFFFF):06x}"
        except: return "#0078D7"

    def get_shine_phase(self): return self._shine_phase
    def set_shine_phase(self, value): self._shine_phase = value; self.update()
    shine_phase = pyqtProperty(float, get_shine_phase, set_shine_phase)

    def get_charging_phase(self): return self._charging_phase
    def set_charging_phase(self, value): self._charging_phase = value; self.update()
    charging_phase = pyqtProperty(float, get_charging_phase, set_charging_phase)

    def setup_autostart(self):
        if os.getenv("LOBO_ENABLE_AUTOSTART", "0").strip().lower() not in ("1", "true", "yes"):
            return
        try:
            app_path = sys.executable if getattr(sys, 'frozen', False) else f'"{sys.executable}" "{sys.argv[0]}"'
            key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0, winreg.KEY_SET_VALUE)
            winreg.SetValueEx(key, "DynamicIsland", 0, winreg.REG_SZ, app_path)
            winreg.CloseKey(key)
        except Exception as e: print("Autostart error:", e)

    def init_ui(self):
        self.main_layout = QVBoxLayout(self); self.main_layout.setContentsMargins(0, 0, 0, 0); self.main_layout.setSpacing(0)
        self.island_root = QWidget(self)
        self.island_root.setObjectName("IslandRoot")
        # Reduced horizontal margins from 15 to 5 to prevent clipping of wide content
        self.island_root_layout = QVBoxLayout(self.island_root); self.island_root_layout.setContentsMargins(5, 0, 5, 0); self.island_root_layout.setSpacing(0)
        self.content_container = QWidget(); self.content_layout = QVBoxLayout(self.content_container); self.content_layout.setContentsMargins(0, 0, 0, 0); self.content_layout.setSpacing(0)
        self.content_opacity = QGraphicsOpacityEffect(self.content_container); self.content_container.setGraphicsEffect(self.content_opacity)
        self.header_widget = QWidget(); self.header_widget.setMinimumHeight(36); self.header_layout = QHBoxLayout(self.header_widget); self.header_layout.setContentsMargins(20, 0, 20, 0); self.header_layout.setSpacing(8)
        self.status_icon = QLabel(); self.status_icon.setObjectName("IconLabel"); self.status_icon.setFixedSize(22, 22)
        self.status_icon.setPixmap(qta.icon('mdi.circle', color=self.accent_color).pixmap(20, 20))
        self.lobo_eyes = LoboEyesWidget(self); self.lobo_eyes.hide()
        self.status_text = QLabel(""); self.status_text.setObjectName("TitleLabel")
        self.header_layout.addWidget(self.status_icon); self.header_layout.addWidget(self.lobo_eyes); self.header_layout.addWidget(self.status_text)
        self.media_controls = QWidget(); self.media_controls_layout = QHBoxLayout(self.media_controls); self.media_controls_layout.setContentsMargins(0, 0, 0, 0); self.media_controls_layout.setSpacing(2)
        self.btn_prev = _PillActionButton(icon=qta.icon('mdi.skip-previous', color='white'), on_press_cancel=self._cancel_hover_expand)
        self.btn_play = _PillActionButton(icon=qta.icon('mdi.play', color='white'), on_press_cancel=self._cancel_hover_expand)
        self.btn_next = _PillActionButton(icon=qta.icon('mdi.skip-next', color='white'), on_press_cancel=self._cancel_hover_expand)
        for b in [self.btn_prev, self.btn_play, self.btn_next]: b.setObjectName("MediaButton")
        self.btn_prev.clicked.connect(self.media_monitor.prev_track); self.btn_play.clicked.connect(self.media_monitor.toggle_play_pause); self.btn_next.clicked.connect(self.media_monitor.next_track)
        for b in [self.btn_prev, self.btn_play, self.btn_next]: self.media_controls_layout.addWidget(b)
        self.btn_voice = _PillActionButton(
            icon=qta.icon('mdi.microphone', color='#38bdf8'),
            on_press_cancel=self._cancel_hover_expand,
            parent=self,
        )
        self.btn_voice.setObjectName("MediaButton")
        self.btn_voice.setFixedSize(26, 26)
        self.btn_voice.setToolTip("Ask Max (Ctrl+Shift+L)")
        self.btn_voice.clicked.connect(self.trigger_lobo_voice)
        self.btn_voice.show()
        self.perf_widget = QWidget(); self.perf_layout = QHBoxLayout(self.perf_widget); self.perf_layout.setContentsMargins(0, 0, 0, 0); self.perf_layout.setSpacing(8)
        self.cpu_label = QLabel("CPU: 0%"); self.cpu_label.setObjectName("PerfLabel")
        self.ram_label = QLabel("RAM: 0%"); self.ram_label.setObjectName("PerfLabel")
        self.perf_layout.addWidget(self.cpu_label); self.perf_layout.addWidget(self.ram_label)
        self.header_layout.addStretch(); self.header_layout.addWidget(self.media_controls); self.header_layout.addWidget(self.perf_widget); self.header_layout.addWidget(self.btn_voice); self.media_controls.hide(); self.perf_widget.hide()

        self.lobo_dashboard_panel = self.create_lobo_dashboard_panel()
        self.media_player_panel = self.create_media_player_panel()
        self.perf_panel = self.create_perf_panel()
        self.weather_panel = self.create_weather_panel()
        self.calendar_panel = self.create_calendar_panel()
        self.month_panel = self.create_month_panel()
        self.basics_panel = self.create_basics_panel()

        for p in [
            self.lobo_dashboard_panel,
            self.media_player_panel,
            self.perf_panel,
            self.weather_panel,
            self.calendar_panel,
            self.month_panel,
            self.basics_panel,
        ]:
            p.hide()

        for _ in range(4):
            ball = ControlBall(self)
            ball.hide()
            ball.move(-100, -100)
            self.control_balls.append(ball)

        self.content_layout.addWidget(self.header_widget)
        self.content_layout.addWidget(self.lobo_dashboard_panel)
        self.content_layout.addWidget(self.media_player_panel)
        self.content_layout.addWidget(self.perf_panel)
        self.content_layout.addWidget(self.weather_panel)
        self.content_layout.addWidget(self.calendar_panel)
        self.content_layout.addWidget(self.month_panel)
        self.content_layout.addWidget(self.basics_panel)
        
        self.island_root_layout.addWidget(self.content_container); self.update_content()
        # Removed hardcoded move(15, 0) which was causing right-side clipping
        self.update_island_geometry(self.get_island_rect(), self.get_current_radius())

    def setup_monitors(self):
        self.perf_monitor = PerfMonitor(parent=self); self.perf_monitor.metrics_updated.connect(self.update_perf); self.perf_monitor.start()
        self.media_monitor = MediaMonitor(self); self.media_monitor.media_updated.connect(self.update_media); self.media_monitor.start()
        self.media_monitor.lyrics_updated.connect(self.update_lyrics)
        self.key_monitor = KeyLockMonitor(self); self.key_monitor.lock_changed.connect(self.show_key_event); self.key_monitor.start()
        self.notif_monitor = NotificationMonitor(self); self.notif_monitor.notification_received.connect(self.show_notification); self.notif_monitor.start()
        
                                              
        loc = self.settings.get("location", "Varanasi, India")
        lat = self.settings.get("lat", 25.3333)
        lon = self.settings.get("lon", 83.0)
        self.weather_monitor = WeatherMonitor(city=loc, lat=lat, lon=lon)
        self.weather_monitor.weather_updated.connect(self.update_weather)
        self.weather_monitor.start()

        self.brain_client = BrainClient(parent=self)
        self.media_monitor.media_snapshot_updated.connect(self.update_media_snapshot)
        self.media_monitor.media_snapshot_updated.connect(self.brain_client.update_media_from_dict)
        self.brain_client.connection_changed.connect(self.on_brain_connection_changed)
        self.brain_client.state_changed.connect(self.on_brain_state_changed)
        self.brain_client.challenge_received.connect(self.on_brain_2fa_challenge)
        self.brain_client.challenge_resolved.connect(self.on_brain_2fa_resolved)
        self.brain_client.reply_received.connect(self.on_brain_reply_received)
        self.brain_client.transcript_received.connect(self.on_brain_transcript_received)
        self.brain_client.island_config_received.connect(self.apply_island_config)
        self.brain_client.island_test_received.connect(self.on_island_test_received)
        self.brain_client.passkey_challenge_received.connect(self.on_brain_passkey_challenge)
        self.brain_client.passkey_status_received.connect(self.on_brain_passkey_status)
        self.brain_client.passkey_resolved_received.connect(self.on_brain_passkey_resolved)

    def update_island_geometry(self, rect, radius):
        if not hasattr(self, 'island_root'): return
        self.island_root.setGeometry(int(rect.x()), int(rect.y()), int(rect.width()), int(rect.height()))
        path = QPainterPath()
        if self.island_style == "Notch Nook":
            path.moveTo(0, 0)
            path.lineTo(rect.width(), 0)
            path.lineTo(rect.width(), rect.height() - radius)
            path.quadTo(rect.width(), rect.height(), rect.width() - radius, rect.height())
            path.lineTo(radius, rect.height())
            path.quadTo(0, rect.height(), 0, rect.height() - radius)
            path.closeSubpath()
        else:
            path.addRoundedRect(QRectF(0, 0, rect.width(), rect.height()), radius, radius)
        self.island_root.setMask(QRegion(path.toFillPolygon().toPolygon()))

    def paint_charging_ears(self, painter, rect, radius):
        p = self.charging_phase
        if p <= 0: return
        
        opacity = math.sin(p * math.pi)
        centerX = rect.center().x()
        centerY = rect.top() + rect.height() / 2
        
        painter.save()
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_Screen)

                                                    
        glow_path = QPainterPath()
        glow_path.addRoundedRect(rect.adjusted(-20*opacity, -10*opacity, 20*opacity, 10*opacity), radius+10, radius+10)
        
                                 
        for i in range(5):
            alpha = int(70 * opacity / (i + 1))
            glow_grad = QRadialGradient(rect.center(), rect.width() / 1.5)
                                                         
            color = QColor(0, 255, 255, alpha) if i % 2 == 0 else QColor(140, 0, 255, alpha)
            painter.setPen(QPen(color, 12 + i*8, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap, Qt.PenJoinStyle.RoundJoin))
            painter.drawPath(glow_path)

                                                        
        beam_len = 500 * opacity
        left_edge = rect.left()
        right_edge = rect.right()
        
                                   
        for i in range(3):
            beam_w = 4 - i
            if beam_w <= 0: continue
            alpha = int(180 * opacity / (i + 1))
            r_beam_grad = QLinearGradient(right_edge, centerY, right_edge + beam_len, centerY)
            r_beam_grad.setColorAt(0.0, QColor(255, 255, 255, alpha))
            r_beam_grad.setColorAt(0.1, QColor(0, 240, 255, alpha))
            r_beam_grad.setColorAt(0.5, QColor(160, 0, 255, alpha // 2))
            r_beam_grad.setColorAt(1.0, QColor(0, 0, 0, 0))
            
            painter.setPen(QPen(QBrush(r_beam_grad), beam_w + 1, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
            painter.setBrush(Qt.BrushStyle.NoBrush)
            painter.drawLine(QPointF(right_edge, centerY), QPointF(right_edge + beam_len, centerY))

                                  
        for i in range(3):
            beam_w = 4 - i
            if beam_w <= 0: continue
            alpha = int(180 * opacity / (i + 1))
            l_beam_grad = QLinearGradient(left_edge, centerY, left_edge - beam_len, centerY)
            l_beam_grad.setColorAt(0.0, QColor(255, 255, 255, alpha))
            l_beam_grad.setColorAt(0.1, QColor(0, 240, 255, alpha))
            l_beam_grad.setColorAt(0.5, QColor(160, 0, 255, alpha // 2))
            l_beam_grad.setColorAt(1.0, QColor(0, 0, 0, 0))
            
            painter.setPen(QPen(QBrush(l_beam_grad), beam_w + 1, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
            painter.drawLine(QPointF(left_edge, centerY), QPointF(left_edge - beam_len, centerY))

                                      
        painter.setBrush(QColor(255, 255, 255, int(255 * opacity)))
        painter.setPen(Qt.PenStyle.NoPen)
        painter.drawEllipse(QPointF(right_edge, centerY), 4, 3)
        painter.drawEllipse(QPointF(left_edge, centerY), 4, 3)
        
        painter.restore()

    def check_power_status(self):
        try:
            battery = psutil.sensors_battery()
            if battery:
                is_plugged = battery.power_plugged
                if is_plugged and not self.last_power_plugged:
                    self.trigger_charging_anim()
                self.last_power_plugged = is_plugged
        except: pass

    def trigger_charging_anim(self):
        self.is_charging = True
        self.execute_liquid_transition()
        self.charging_anim.stop()
        self.charging_anim.setStartValue(0.0)
        self.charging_anim.setEndValue(1.0)
        self.charging_anim.start()
        QTimer.singleShot(3100, self.cleanup_charging_anim)

    def cleanup_charging_anim(self):
        self.is_charging = False
        self.charging_phase = 0.0
        self.execute_liquid_transition()

    def show_key_event(self, name, is_on):
        self.event_title = name; self.event_text = ("ENABLED" if is_on else "DISABLED")
        if self.current_state == "Notify": self.update_feature_view(); self.execute_liquid_transition()
        else: self.change_state("Notify")
        self.revert_timer.start(2500)

    def show_notification(self, app, title, text):
        if hasattr(self, "brain_client"):
            self.brain_client.send_notification_event(app, title, text)
        self.event_title = app; self.event_text = (f"{title}: {text}" if title else text)
        if self.current_state == "Notify": self.update_feature_view(); self.execute_liquid_transition()
        else: self.change_state("Notify")
        self.revert_timer.start(3500)

    def paint_weather_bg(self, painter, rect, radius):
        painter.save()
        painter.setOpacity(self._weather_bg_opacity)
        p = self.weather_bg_phase * 2 * math.pi
        
                        
        grad = QLinearGradient(rect.topLeft(), rect.bottomLeft())
        grad.setColorAt(0, QColor(20, 40, 100))
        grad.setColorAt(1, QColor(10, 20, 60))
        painter.setBrush(grad); self._draw_shape(painter, rect, radius)
        
                       
        painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_Screen)
        for i, color in enumerate([QColor(60, 130, 250, 120), QColor(40, 80, 220, 100)]):
            x = rect.center().x() + math.sin(p + i) * (rect.width() * 0.3)
            y = rect.center().y() + math.cos(p * 0.7 + i*2) * (rect.height() * 0.2)
            bloom = QRadialGradient(QPointF(x, y), rect.width() * 0.6)
            bloom.setColorAt(0, color); bloom.setColorAt(1, Qt.GlobalColor.transparent)
            painter.setBrush(bloom); self._draw_shape(painter, rect, radius)
        painter.restore()

    def paint_perf_bg(self, painter, rect, radius):
        painter.save()
        painter.setOpacity(self._perf_bg_opacity)
        p = self.weather_bg_phase * 2 * math.pi                          
        
                                
        grad = QLinearGradient(rect.topLeft(), rect.bottomLeft())
        grad.setColorAt(0, QColor(0, 40, 20))
        grad.setColorAt(1, QColor(0, 20, 10))
        painter.setBrush(grad); self._draw_shape(painter, rect, radius)
        
                            
        painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_Screen)
        for i, color in enumerate([QColor(50, 255, 50, 80), QColor(200, 255, 0, 60)]):
            x = rect.center().x() + math.sin(p * 0.8 + i*1.5) * (rect.width() * 0.35)
            y = rect.center().y() + math.cos(p * 0.5 + i) * (rect.height() * 0.25)
            bloom = QRadialGradient(QPointF(x, y), rect.width() * 0.5)
            bloom.setColorAt(0, color); bloom.setColorAt(1, Qt.GlobalColor.transparent)
            painter.setBrush(bloom); self._draw_shape(painter, rect, radius)
        painter.restore()

    def paint_calendar_bg(self, painter, rect, radius):
        painter.save()
        painter.setOpacity(self._calendar_bg_opacity)
        p = self.weather_bg_phase * 2 * math.pi
        
                               
        grad = QLinearGradient(rect.topLeft(), rect.bottomLeft())
        grad.setColorAt(0, QColor(60, 40, 0))
        grad.setColorAt(1, QColor(30, 20, 0))
        painter.setBrush(grad); self._draw_shape(painter, rect, radius)
        
                                    
        painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_Screen)
        for i, color in enumerate([QColor(255, 180, 0, 90), QColor(255, 255, 0, 60)]):
            x = rect.center().x() + math.sin(p * 0.9 + i*2) * (rect.width() * 0.3)
            y = rect.center().y() + math.cos(p * 0.6 + i) * (rect.height() * 0.2)
            bloom = QRadialGradient(QPointF(x, y), rect.width() * 0.55)
            bloom.setColorAt(0, color); bloom.setColorAt(1, Qt.GlobalColor.transparent)
            painter.setBrush(bloom); self._draw_shape(painter, rect, radius)
        painter.restore()

    def paint_month_bg(self, painter, rect, radius):
        painter.save()
        painter.setOpacity(self._month_bg_opacity)
        p = self.weather_bg_phase * 2 * math.pi
        
                                   
        grad = QLinearGradient(rect.topLeft(), rect.bottomLeft())
        grad.setColorAt(0, QColor(30, 0, 50))
        grad.setColorAt(1, QColor(15, 0, 30))
        painter.setBrush(grad); self._draw_shape(painter, rect, radius)
        
                                      
        painter.setCompositionMode(QPainter.CompositionMode.CompositionMode_Screen)
        for i, color in enumerate([QColor(180, 0, 255, 80), QColor(255, 0, 180, 60)]):
            x = rect.center().x() + math.sin(p * 1.1 + i) * (rect.width() * 0.3)
            y = rect.center().y() + math.cos(p * 0.8 + i*1.2) * (rect.height() * 0.2)
            bloom = QRadialGradient(QPointF(x, y), rect.width() * 0.5)
            bloom.setColorAt(0, color); bloom.setColorAt(1, Qt.GlobalColor.transparent)
            painter.setBrush(bloom); self._draw_shape(painter, rect, radius)
        painter.restore()

    def create_action_button(self, app_type):
        btn = QPushButton(icon=qta.icon('mdi.open-in-new', color='white'))
        btn.setObjectName("ActionButton")
        btn.setFixedSize(32, 32)
        btn.clicked.connect(lambda: self.open_app(app_type))
        return btn

    def open_app(self, app_type):
        schemes = {"weather": "bingweather:", "month": "ms-settings:dateandtime"}
        if app_type in schemes: webbrowser.open(schemes[app_type])

    def create_weather_panel(self):
        w = QWidget(); l = QVBoxLayout(w); l.setContentsMargins(25, 10, 25, 15); l.setSpacing(12)
        h1 = QHBoxLayout(); self.weather_temp_label = QLabel("--°"); self.weather_temp_label.setStyleSheet("font-size: 38px; font-weight: bold;")
        info = QVBoxLayout(); 
        loc_name = self.settings.get("location", "Varanasi, India")
        self.weather_city_label = QLabel(loc_name); self.weather_city_label.setStyleSheet("font-size: 14px; font-weight: 600;")
        self.weather_cond_label = QLabel("Loading..."); self.weather_cond_label.setStyleSheet("font-size: 11px; color: #AAA;")
        info.addWidget(self.weather_city_label); info.addWidget(self.weather_cond_label); h1.addLayout(info); h1.addStretch(); h1.addWidget(self.weather_temp_label)
        l.addLayout(h1)
        self.hourly_layout = QHBoxLayout(); self.hourly_layout.setSpacing(5)
                           
        self.hourly_slots = []
        for _ in range(5):
            slot = QVBoxLayout(); slot.setSpacing(2); st = QLabel("--"); st.setStyleSheet("font-size: 9px; color: #888;"); st.setAlignment(Qt.AlignmentFlag.AlignCenter)
            si = QLabel(); si.setPixmap(qta.icon("mdi.weather-cloudy", color='white').pixmap(18, 18)); si.setAlignment(Qt.AlignmentFlag.AlignCenter)
            stp = QLabel("--°"); stp.setStyleSheet("font-size: 10px; font-weight: 600;"); stp.setAlignment(Qt.AlignmentFlag.AlignCenter)
            slot.addWidget(st); slot.addWidget(si); slot.addWidget(stp); self.hourly_layout.addLayout(slot)
            self.hourly_slots.append((st, si, stp))
        l.addLayout(self.hourly_layout); return w

    def update_weather(self, data):
        self._latest_weather = dict(data)
        self.weather_temp_label.setText(data["temp"])
        self.weather_city_label.setText(data["city"])
        self.weather_cond_label.setText(data["desc"])
        if hasattr(self, "brain_client"):
            self.brain_client.send_weather_update(
                str(data.get("temp") or ""),
                str(data.get("city") or ""),
                str(data.get("desc") or ""),
            )
        for i, slot in enumerate(data["hourly"]):
            if i < len(self.hourly_slots):
                st, si, stp = self.hourly_slots[i]
                st.setText(slot["time"])
                si.setPixmap(qta.icon(slot["icon"], color='white').pixmap(18, 18))
                stp.setText(slot["temp"])

        
    def create_calendar_panel(self):
        self.calendar_panel_widget = QWidget()
        # Initial size for View Mode
        self.calendar_panel_widget.setFixedSize(self.CALENDAR_W, self.CALENDAR_H)
        cal_layout = QVBoxLayout(self.calendar_panel_widget)
        cal_layout.setContentsMargins(0, 0, 0, 0); cal_layout.setSpacing(0)
        
        # View Mode Container
        self.task_view_widget = QWidget()
        view_layout = QVBoxLayout(self.task_view_widget)
        # Increased horizontal padding for a centered, narrower content look
        view_layout.setContentsMargins(25, 12, 25, 18); view_layout.setSpacing(12)
        
        h = QHBoxLayout(); t = QLabel("Next Up"); t.setStyleSheet("font-weight: bold; font-size: 15px;")
        self.ev_count_label = QLabel("0 tasks"); self.ev_count_label.setStyleSheet("color: #888; font-size: 11px;")
        eb = self.create_action_button("calendar"); eb.setIcon(qta.icon("mdi.pencil", color="white")); eb.clicked.connect(self.open_task_editor)
        # Move pencil to the left to avoid overflow
        h.addWidget(eb); h.addSpacing(5); h.addWidget(t); h.addWidget(self.ev_count_label); h.addStretch()
        view_layout.addLayout(h)
        
        self.tasks_container_widget = QWidget()
        self.tasks_container_layout = QVBoxLayout(self.tasks_container_widget)
        self.tasks_container_layout.setContentsMargins(0, 0, 0, 0); self.tasks_container_layout.setSpacing(10)
        view_layout.addWidget(self.tasks_container_widget); view_layout.addStretch()
        
        # Edit Mode Container
        self.task_edit_widget = QWidget(); self.task_edit_widget.hide()
        edit_layout = QVBoxLayout(self.task_edit_widget)
        # Increased horizontal padding to 25px to make content narrower and centered
        edit_layout.setContentsMargins(25, 20, 25, 20); edit_layout.setSpacing(15)
        
        # Syncing with TaskEditorDialog's premium style but within panel
        self.edit_list = QListWidget()
        self.edit_list.setStyleSheet(f"QListWidget {{ background: transparent; border: none; }} QListWidget::item {{ background: rgba(255,255,255,10); border-radius: 10px; padding: 10px; margin-bottom: 5px; }} QListWidget::item:selected {{ border: 1px solid {self.accent_color}; }}")
        
        # Inputs with glassmorphism styling
        input_grid = QGridLayout(); input_grid.setSpacing(10)
        input_style = f"QLineEdit, QComboBox {{ background-color: rgba(255, 255, 255, 12); border: 1px solid rgba(255, 255, 255, 15); border-radius: 8px; color: white; padding: 10px; font-size: 13px; }} QLineEdit:focus {{ border: 1px solid {self.accent_color}; }}"
        self.edit_name = QLineEdit(); self.edit_name.setPlaceholderText("Task Name"); self.edit_name.setStyleSheet(input_style)
        self.edit_time = QLineEdit(); self.edit_time.setPlaceholderText("Time (e.g. 3:00 PM)"); self.edit_time.setStyleSheet(input_style)
        self.edit_cat = QComboBox(); self.edit_cat.addItems(["Work", "Health", "Personal", "Study", "Other"]); self.edit_cat.setStyleSheet(input_style)
        
        input_grid.addWidget(self.edit_name, 0, 0, 1, 2)
        input_grid.addWidget(self.edit_time, 1, 0)
        input_grid.addWidget(self.edit_cat, 1, 1)
        
        # Buttons with premium feel
        btn_style = "QPushButton { background-color: rgba(255, 255, 255, 10); color: white; border: 1px solid rgba(255, 255, 255, 15); border-radius: 10px; padding: 10px; font-weight: 600; } QPushButton:hover { background-color: rgba(255, 255, 255, 20); }"
        btn_layout = QHBoxLayout()
        add_btn = QPushButton("Add"); add_btn.clicked.connect(self.add_task_integrated); add_btn.setStyleSheet(btn_style)
        del_btn = QPushButton("Delete Selected"); del_btn.clicked.connect(self.delete_task_integrated); del_btn.setStyleSheet(btn_style)
        # Using "and" instead of "&" to avoid mnemonic behavior in Qt
        save_btn = QPushButton("Save and Close"); save_btn.setStyleSheet(f"background-color: {self.accent_color}; color: white; border-radius: 10px; padding: 12px; font-weight: bold;")
        save_btn.clicked.connect(self.save_and_close_editor)
        
        btn_layout.addWidget(add_btn); btn_layout.addWidget(del_btn)
        
        edit_layout.addWidget(QLabel("Manage Tasks", styleSheet="font-weight: bold; font-size: 16px;"))
        edit_layout.addWidget(self.edit_list)
        edit_layout.addLayout(input_grid)
        edit_layout.addLayout(btn_layout)
        edit_layout.addWidget(save_btn)
        
        cal_layout.addWidget(self.task_view_widget)
        cal_layout.addWidget(self.task_edit_widget)
        
        self.refresh_calendar_panel()
        return self.calendar_panel_widget

    def add_task_integrated(self):
        name = self.edit_name.text()
        if name:
            tasks = self.settings.get("tasks", [])
            tasks.append({"name": name, "category": self.edit_cat.currentText(), "time": self.edit_time.text() or "N/A", "color": "#00A0FF"})
            self.settings["tasks"] = tasks
            self.refresh_calendar_panel(); self.edit_name.clear(); self.edit_time.clear()

    def delete_task_integrated(self):
        idx = self.edit_list.currentRow()
        if idx >= 0:
            tasks = self.settings.get("tasks", [])
            tasks.pop(idx); self.settings["tasks"] = tasks
            self.refresh_calendar_panel()

    def save_and_close_editor(self):
        self.save_settings()
        self.open_task_editor() # Toggle back

    def open_task_editor(self):
        self.is_editing_tasks = not self.is_editing_tasks
        self.task_view_widget.setVisible(not self.is_editing_tasks)
        self.task_edit_widget.setVisible(self.is_editing_tasks)
        
        # Adjust internal widget size based on mode
        if self.is_editing_tasks:
            self.calendar_panel_widget.setFixedSize(self.EDIT_W, self.EDIT_H)
        else:
            self.calendar_panel_widget.setFixedSize(self.CALENDAR_W, self.CALENDAR_H)
            
        # Toggle compatibility mode for stability
        if self.is_editing_tasks:
            self._prev_comp = self.compatibility_mode
            self.compatibility_mode = True
        else:
            self.compatibility_mode = getattr(self, "_prev_comp", self.compatibility_mode)
            
        self.recenter_window()
        self.execute_liquid_transition()

    def refresh_calendar_panel(self):
        # Deep clean existing tasks to prevent overlapping ghost widgets
        for child in self.tasks_container_widget.findChildren(QWidget):
            child.hide()
            child.setParent(None)
            child.deleteLater()
            
        while self.tasks_container_layout.count():
            item = self.tasks_container_layout.takeAt(0)
            if item.layout():
                # Manually clear sub-layouts if any remain
                while item.layout().count():
                    si = item.layout().takeAt(0)
                    if si.widget(): si.widget().deleteLater()
            
        tasks = self.settings.get("tasks", DEFAULT_TASKS)
        self.ev_count_label.setText(f"{len(tasks)} tasks")
        
        # Update integrated edit list
        self.edit_list.clear()
        for t in tasks:
            item = QListWidgetItem(f"{t['name']} • {t['time']}\n{t.get('category', 'Task').upper()}")
            self.edit_list.addItem(item)
        
        # Rebuild view list
        shown_count = 0
        for t in tasks[:3]: # Show only first 3 in view mode
            shown_count += 1
            row = QHBoxLayout()
            bar = QFrame(); bar.setFixedWidth(3); bar.setStyleSheet(f"background-color: {t.get('color', '#00A0FF')}; border-radius: 1px;")
            det = QVBoxLayout(); det.setContentsMargins(0, 0, 0, 0); det.setSpacing(1)
            n = QLabel(t['name']); n.setStyleSheet("font-size: 13px; font-weight: 600; padding: 0px;")
            c = QLabel(t.get('category', 'Task')); c.setStyleSheet("font-size: 10px; color: #888; padding: 0px;")
            det.addWidget(n); det.addWidget(c)
            tm = QLabel(t.get('time', '')); tm.setStyleSheet("font-size: 11px; font-weight: 500;")
            row.addWidget(bar); row.addLayout(det); row.addStretch(); row.addWidget(tm)
            self.tasks_container_layout.addLayout(row)
            
        # Calculate dynamic height for View Mode
        # Base height (Header + Margins) approx 80px, each task approx 35px for better breathing room
        self.CALENDAR_H = 80 + (shown_count * 35)
        if shown_count == 0: self.CALENDAR_H = 105
        
        if not self.is_editing_tasks:
            self.calendar_panel_widget.setFixedSize(self.CALENDAR_W, self.CALENDAR_H)
            # If we are in Hover state and looking at calendar, trigger a smooth transition to new size
            if self.current_state == "Hover" and self.features[self.current_feature_index] == "calendar":
                self.execute_liquid_transition()

    def create_perf_panel(self):
        w = QWidget(); l = QVBoxLayout(w); l.setContentsMargins(25, 12, 25, 18); l.setSpacing(12)
        header = QHBoxLayout(); title = QLabel("System Status"); title.setStyleSheet("font-weight: bold; font-size: 15px;")
        header.addWidget(title); header.addStretch(); header.addWidget(self.create_action_button("month"))           
        l.addLayout(header)

                         
        def add_item(layout, icon, label):
            v = QVBoxLayout(); v.setSpacing(4)
            h = QHBoxLayout(); ico = QLabel(); ico.setPixmap(qta.icon(icon, color="white").pixmap(14, 14))
            txt = QLabel(label); txt.setStyleSheet("font-size: 11px; color: #888; font-weight: 600;")
            h.addWidget(ico); h.addWidget(txt); h.addStretch()
            val = QLabel("0%"); val.setStyleSheet("font-size: 13px; font-weight: 600;")
            bar = QProgressBar(); bar.setFixedHeight(4); bar.setTextVisible(False); bar.setMaximum(100)
            bar.setStyleSheet("QProgressBar { background-color: #222; border-radius: 2px; border: none; } QProgressBar::chunk { background: qlineargradient(x1:0, y1:0, x2:1, y2:0, stop:0 #00FF80, stop:1 #80FF00); border-radius: 2px; }")
            v.addLayout(h); v.addWidget(val); v.addWidget(bar)
            layout.addLayout(v); return bar, val

        r1 = QHBoxLayout(); r1.setSpacing(30)
        self.cpu_bar_L = add_item(r1, "mdi.cpu-64-bit", "CPU")
        self.ram_bar_L = add_item(r1, "mdi.memory", "RAM")
        l.addLayout(r1)

        r2 = QHBoxLayout(); r2.setSpacing(30)
        self.disk_bar_L = add_item(r2, "mdi.harddisk", "STORAGE")
        
        nv = QVBoxLayout(); nv.setSpacing(4)
        nh = QHBoxLayout(); nico = QLabel(); nico.setPixmap(qta.icon("mdi.web", color="white").pixmap(14, 14))
        ntxt = QLabel("NETWORK"); ntxt.setStyleSheet("font-size: 11px; color: #888; font-weight: 600;")
        nh.addWidget(nico); nh.addWidget(ntxt); nh.addStretch(); nv.addLayout(nh)
        self.net_down_L = QLabel("↓ 0 KB/s"); self.net_up_L = QLabel("↑ 0 KB/s")
        for lb in [self.net_down_L, self.net_up_L]: lb.setStyleSheet("font-size: 12px; font-weight: 600;")
        nv.addWidget(self.net_down_L); nv.addWidget(self.net_up_L); r2.addLayout(nv)
        l.addLayout(r2); return w
        return w

    def create_month_panel(self):
        w = QWidget(); l = QVBoxLayout(w); l.setContentsMargins(25, 8, 25, 18); l.setSpacing(8)
        now = datetime.datetime.now(); days = (datetime.date(now.year, now.month + 1, 1) - datetime.date(now.year, now.month, 1)).days if now.month < 12 else 31
        header = QHBoxLayout(); title = QLabel(now.strftime("%B Progress")); title.setStyleSheet("font-weight: bold; font-size: 14px;")
        perc = QLabel(f"{int(now.day/days*100)}%"); perc.setStyleSheet("color: #00A0FF; font-weight: bold; font-size: 14px;")
        header.addWidget(title); header.addStretch(); header.addWidget(perc); header.addWidget(self.create_action_button("month"))
        l.addLayout(header); grid = QGridLayout(); grid.setSpacing(8); grid.setContentsMargins(0, 5, 0, 0)
        for i in range(days):
            dot = QFrame(); dot.setFixedSize(12, 12); color = "#00A0FF" if (i+1) <= now.day else "#333"
            dot.setStyleSheet(f"background-color: {color}; border-radius: 6px;"); grid.addWidget(dot, i//10, i%10)
        l.addLayout(grid); return w

    def create_basics_panel(self):
        w = QWidget(); l = QHBoxLayout(w); l.setContentsMargins(25, 0, 25, 0); l.setSpacing(10); l.setAlignment(Qt.AlignmentFlag.AlignCenter)
        btn_l = QPushButton("<", objectName="NavButton"); btn_r = QPushButton(">", objectName="NavButton")
        btn_l.clicked.connect(lambda: self.scroll_controls(-1)); btn_r.clicked.connect(lambda: self.scroll_controls(1))
        lbl = QLabel("Basics"); lbl.setStyleSheet("font-size: 15px; font-weight: 700; color: #BBB; letter-spacing: 1.2px;")
        l.addWidget(btn_l); l.addWidget(lbl); l.addWidget(btn_r); return w

    def _build_media_card_widgets(self):
        card = QFrame()
        card.setStyleSheet(
            "QFrame { background-color: rgba(15, 23, 42, 185); "
            "border: 1px solid rgba(34, 197, 94, 85); border-radius: 12px; }"
        )
        layout = QVBoxLayout(card)
        layout.setContentsMargins(12, 8, 12, 8)
        layout.setSpacing(4)

        top = QHBoxLayout()
        top.setSpacing(6)
        badge = QLabel("❚❚ MEDIA")
        badge.setStyleSheet("font-size: 10px; font-weight: 700; color: #22c55e; border: none; background: transparent;")
        time_lbl = QLabel("0:00 / 0:00")
        time_lbl.setStyleSheet("font-size: 10px; color: #94a3b8; border: none; background: transparent;")

        prev_btn = _PillActionButton(icon=qta.icon("mdi.skip-previous", color="white"), on_press_cancel=self._cancel_hover_expand)
        play_btn = _PillActionButton(icon=qta.icon("mdi.play", color="white"), on_press_cancel=self._cancel_hover_expand)
        next_btn = _PillActionButton(icon=qta.icon("mdi.skip-next", color="white"), on_press_cancel=self._cancel_hover_expand)
        for btn in (prev_btn, play_btn, next_btn):
            btn.setObjectName("MediaButton")
            btn.setFixedSize(22, 22)
        prev_btn.clicked.connect(self.media_monitor.prev_track)
        play_btn.clicked.connect(self.media_monitor.toggle_play_pause)
        next_btn.clicked.connect(self.media_monitor.next_track)

        top.addWidget(badge)
        top.addStretch()
        top.addWidget(time_lbl)
        top.addWidget(prev_btn)
        top.addWidget(play_btn)
        top.addWidget(next_btn)
        layout.addLayout(top)

        title_lbl = QLabel("No active media")
        title_lbl.setStyleSheet("font-size: 12px; font-weight: 700; color: #f8fafc; border: none; background: transparent;")
        artist_lbl = QLabel("")
        artist_lbl.setStyleSheet("font-size: 10px; color: #94a3b8; border: none; background: transparent;")
        layout.addWidget(title_lbl)
        layout.addWidget(artist_lbl)

        prog = QProgressBar()
        prog.setFixedHeight(4)
        prog.setTextVisible(False)
        prog.setMaximum(1000)
        prog.setValue(0)
        prog.setStyleSheet(
            "QProgressBar { background-color: #1e293b; border-radius: 2px; border: none; } "
            "QProgressBar::chunk { background-color: #22c55e; border-radius: 2px; }"
        )
        layout.addWidget(prog)

        return {
            "card": card,
            "badge": badge,
            "time": time_lbl,
            "title": title_lbl,
            "artist": artist_lbl,
            "progress": prog,
            "play_btn": play_btn,
        }

    def create_media_player_panel(self):
        w = QWidget()
        layout = QVBoxLayout(w)
        layout.setContentsMargins(18, 4, 18, 12)
        layout.setSpacing(6)
        self._media_tab_widgets = self._build_media_card_widgets()
        layout.addWidget(self._media_tab_widgets["card"])
        return w

    def create_lobo_dashboard_panel(self):
        w = QWidget()
        root = QVBoxLayout(w)
        root.setContentsMargins(18, 4, 18, 12)
        root.setSpacing(8)

        # 1. LOBO Status & Voice Bar
        voice_card = QFrame()
        voice_card.setStyleSheet(
            "QFrame { background-color: rgba(255, 255, 255, 10); "
            "border: 1px solid rgba(56, 189, 248, 60); border-radius: 12px; }"
        )
        vc_layout = QVBoxLayout(voice_card)
        vc_layout.setContentsMargins(12, 8, 12, 8)
        vc_layout.setSpacing(6)

        top_row = QHBoxLayout()
        top_row.setSpacing(8)
        self.dash_state_badge = QLabel("IDLE")
        self.dash_state_badge.setStyleSheet(
            "font-size: 10px; font-weight: 700; color: #38bdf8; "
            "background-color: rgba(56, 189, 248, 28); border-radius: 6px; padding: 2px 7px; border: none;"
        )
        self.dash_conn_label = QLabel("Brain Offline")
        self.dash_conn_label.setStyleSheet("font-size: 10px; color: #94a3b8; border: none; background: transparent;")
        self.dash_voice_btn = _PillActionButton(
            "Ask Max (Ctrl+Shift+L)",
            icon=qta.icon("mdi.microphone", color="white"),
            on_press_cancel=self._cancel_hover_expand,
            parent=self,
        )
        self.dash_voice_btn.setFixedHeight(28)
        self.dash_voice_btn.setStyleSheet(
            "QPushButton { background-color: #0284c7; color: white; border: 1px solid #38bdf8; "
            "border-radius: 9px; padding: 0px 10px; font-size: 11px; font-weight: 700; } "
            "QPushButton:hover { background-color: #0369a1; } "
            "QPushButton:pressed { background-color: #075985; }"
        )
        self.dash_voice_btn.clicked.connect(self.trigger_lobo_voice)

        top_row.addWidget(self.dash_state_badge)
        top_row.addWidget(self.dash_conn_label)
        top_row.addStretch()
        top_row.addWidget(self.dash_voice_btn)
        vc_layout.addLayout(top_row)

        self.dash_reply_label = QLabel("Click Ask Max, press Ctrl+Shift+L, or say \"Hey Max\".")
        self.dash_reply_label.setWordWrap(True)
        self.dash_reply_label.setStyleSheet("font-size: 11px; color: #e2e8f0; border: none; background: transparent;")
        vc_layout.addWidget(self.dash_reply_label)
        root.addWidget(voice_card)

        # 2. 2FA Action Card (visible during WAITING_2FA)
        self.dash_2fa_card = QFrame()
        self.dash_2fa_card.setStyleSheet(
            "QFrame { background-color: rgba(153, 27, 27, 195); "
            "border: 1.5px solid #f59e0b; border-radius: 12px; }"
        )
        c2fa_layout = QVBoxLayout(self.dash_2fa_card)
        c2fa_layout.setContentsMargins(12, 8, 12, 8)
        c2fa_layout.setSpacing(6)

        c2fa_hdr = QLabel("⚠ PHYSICAL 2FA APPROVAL REQUIRED")
        c2fa_hdr.setStyleSheet("font-size: 10px; font-weight: 800; color: #fde68a; border: none; background: transparent;")
        self.dash_2fa_action_label = QLabel("Pending sensitive command")
        self.dash_2fa_action_label.setWordWrap(True)
        self.dash_2fa_action_label.setStyleSheet("font-size: 12px; font-weight: 600; color: #ffffff; border: none; background: transparent;")

        btn_row = QHBoxLayout()
        btn_row.setSpacing(8)
        self.dash_approve_btn = _PillActionButton(
            "Approve",
            icon=qta.icon("mdi.check", color="white"),
            on_press_cancel=self._cancel_hover_expand,
            parent=self,
        )
        self.dash_approve_btn.setFixedHeight(28)
        self.dash_approve_btn.setStyleSheet(
            "QPushButton { background-color: #15803d; color: white; border: 1px solid #22c55e; "
            "border-radius: 8px; padding: 0px 12px; font-size: 11px; font-weight: 700; } "
            "QPushButton:hover { background-color: #166534; }"
        )
        self.dash_approve_btn.clicked.connect(self.approve_2fa)

        self.dash_deny_btn = _PillActionButton(
            "Deny",
            icon=qta.icon("mdi.close", color="white"),
            on_press_cancel=self._cancel_hover_expand,
            parent=self,
        )
        self.dash_deny_btn.setFixedHeight(28)
        self.dash_deny_btn.setStyleSheet(
            "QPushButton { background-color: #b91c1c; color: white; border: 1px solid #ef4444; "
            "border-radius: 8px; padding: 0px 12px; font-size: 11px; font-weight: 700; } "
            "QPushButton:hover { background-color: #991b1b; }"
        )
        self.dash_deny_btn.clicked.connect(self.deny_2fa)

        btn_row.addWidget(self.dash_approve_btn)
        btn_row.addWidget(self.dash_deny_btn)
        c2fa_layout.addWidget(c2fa_hdr)
        c2fa_layout.addWidget(self.dash_2fa_action_label)
        c2fa_layout.addLayout(btn_row)
        self.dash_2fa_card.hide()
        root.addWidget(self.dash_2fa_card)

        # 2b. Per-Connection Desktop Passkey Card (shown on first task after Max connects)
        self.dash_passkey_card = QFrame()
        self.dash_passkey_card.setStyleSheet(
            "QFrame { background-color: rgba(56, 189, 248, 22); border: 1px solid rgba(56, 189, 248, 120); border-radius: 14px; }"
        )
        pk_layout = QVBoxLayout(self.dash_passkey_card)
        pk_layout.setContentsMargins(12, 10, 12, 10)
        pk_layout.setSpacing(6)
        pk_hdr = QLabel("SESSION PASSKEY REQUIRED")
        pk_hdr.setStyleSheet("font-size: 9px; font-weight: 800; color: #38bdf8; letter-spacing: 0.8px; border: none; background: transparent;")
        self.dash_passkey_msg_label = QLabel("Enter passkey to unlock Max Lobo for this session.")
        self.dash_passkey_msg_label.setWordWrap(True)
        self.dash_passkey_msg_label.setStyleSheet("font-size: 11px; color: #e2e8f0; border: none; background: transparent;")
        self.dash_passkey_input = QLineEdit()
        self.dash_passkey_input.setEchoMode(QLineEdit.EchoMode.Password)
        self.dash_passkey_input.setPlaceholderText("Enter passkey")
        self.dash_passkey_input.setMaxLength(32)
        self.dash_passkey_input.setStyleSheet(
            "QLineEdit { background-color: rgba(15, 23, 42, 200); border: 1px solid rgba(148, 163, 184, 120); "
            "border-radius: 8px; color: #ffffff; padding: 6px 10px; font-size: 13px; }"
            "QLineEdit:focus { border: 1px solid #38bdf8; }"
        )
        self.dash_passkey_input.returnPressed.connect(self.submit_passkey)
        pk_btn_row = QHBoxLayout()
        pk_btn_row.setSpacing(8)
        self.dash_pk_unlock_btn = QPushButton("Unlock")
        self.dash_pk_unlock_btn.setStyleSheet(
            "QPushButton { background-color: #0284c7; color: #ffffff; border: none; border-radius: 8px; padding: 6px 12px; font-weight: 700; font-size: 11px; }"
            "QPushButton:hover { background-color: #0369a1; }"
        )
        self.dash_pk_unlock_btn.clicked.connect(self.submit_passkey)
        self.dash_pk_cancel_btn = QPushButton("Cancel")
        self.dash_pk_cancel_btn.setStyleSheet(
            "QPushButton { background-color: rgba(255, 255, 255, 24); color: #e2e8f0; border: none; border-radius: 8px; padding: 6px 12px; font-weight: 600; font-size: 11px; }"
            "QPushButton:hover { background-color: rgba(255, 255, 255, 42); }"
        )
        self.dash_pk_cancel_btn.clicked.connect(self.cancel_passkey)
        pk_btn_row.addWidget(self.dash_pk_unlock_btn)
        pk_btn_row.addWidget(self.dash_pk_cancel_btn)
        pk_layout.addWidget(pk_hdr)
        pk_layout.addWidget(self.dash_passkey_msg_label)
        pk_layout.addWidget(self.dash_passkey_input)
        pk_layout.addLayout(pk_btn_row)
        self.dash_passkey_card.hide()
        root.addWidget(self.dash_passkey_card)

        # 3. Live Media Widget
        self._dash_media_widgets = self._build_media_card_widgets()
        self.dash_media_card = self._dash_media_widgets["card"]
        self.dash_media_card.hide()
        root.addWidget(self.dash_media_card)

        # 4. Compact System Telemetry Strip
        strip = QFrame()
        strip.setStyleSheet(
            "QFrame { background-color: rgba(255, 255, 255, 8); border-radius: 8px; border: none; }"
        )
        strip_layout = QHBoxLayout(strip)
        strip_layout.setContentsMargins(10, 4, 10, 4)
        strip_layout.setSpacing(12)
        self.dash_cpu_badge = QLabel("CPU 0%")
        self.dash_ram_badge = QLabel("RAM 0%")
        self.dash_disk_badge = QLabel("DISK 0%")
        for lbl in (self.dash_cpu_badge, self.dash_ram_badge, self.dash_disk_badge):
            lbl.setStyleSheet("font-size: 10px; font-weight: 700; color: #cbd5e1; border: none; background: transparent;")
            strip_layout.addWidget(lbl)
        strip_layout.addStretch()
        hint = QLabel("Scroll: Panels")
        hint.setStyleSheet("font-size: 9px; color: #64748b; border: none; background: transparent;")
        strip_layout.addWidget(hint)
        root.addWidget(strip)

        return w

    def _has_active_media(self):
        return bool((self.media_title or "").strip()) and self.media_state in ("Playing", "Paused")

    def _is_playing_media(self):
        return bool(self.media_playing and (self.media_title or "").strip())

    def _get_lobo_dashboard_size(self):
        h = 176
        if self.lobo_state == "WAITING_2FA" and self.island_remote_cfg.get("show_2fa_buttons", True):
            h += 102
        if self.lobo_state == "WAITING_PASSKEY":
            h += 126
        if self._has_active_media() and self.island_remote_cfg.get("show_media_pill", True):
            h += 88
        return int(round(self.DASH_W * self._size_scale)), h

    @staticmethod
    def _fmt_mmss(seconds):
        sec = max(0, int(round(float(seconds or 0.0))))
        return f"{sec // 60}:{sec % 60:02d}"

    def _sync_media_widgets(self):
        playing = self._is_playing_media()
        active = self._has_active_media()
        title = (self.media_title or "No active media").strip() or "No active media"
        artist = (self.media_artist or "").strip()
        pos = float(self.media_position or 0.0)
        dur = float(self.media_duration or 0.0)
        pct = int(round(max(0.0, min(1.0, pos / dur)) * 1000)) if dur > 0.0 else 0
        time_text = f"{self._fmt_mmss(pos)} / {self._fmt_mmss(dur)}" if dur > 0.0 else self._fmt_mmss(pos)

        for widgets in (getattr(self, "_dash_media_widgets", None), getattr(self, "_media_tab_widgets", None)):
            if not widgets:
                continue
            widgets["badge"].setText("▶ NOW PLAYING" if playing else ("❚❚ PAUSED" if active else "❚❚ MEDIA"))
            widgets["badge"].setStyleSheet(
                f"font-size: 10px; font-weight: 700; color: {'#22c55e' if playing else '#38bdf8'}; border: none; background: transparent;"
            )
            widgets["title"].setText(title[:42] + ("..." if len(title) > 42 else ""))
            widgets["artist"].setText(artist[:44] if artist else ("Listening..." if active else "Start Spotify or YouTube Music"))
            widgets["time"].setText(time_text)
            widgets["progress"].setValue(pct)
            widgets["play_btn"].setIcon(qta.icon("mdi.pause" if playing else "mdi.play", color="white"))

        if hasattr(self, "dash_media_card"):
            self.dash_media_card.setVisible(active and self.island_remote_cfg.get("show_media_pill", True))

    def _sync_lobo_dashboard(self):
        if not hasattr(self, "lobo_dashboard_panel"):
            return
        state_colors = {
            "IDLE": "#38bdf8",
            "LISTENING": "#38bdf8",
            "THINKING": "#f59e0b",
            "TOOL_CALL": "#f59e0b",
            "SPEAKING": "#22c55e",
            "WAITING_2FA": "#ef4444",
            "WAITING_PASSKEY": "#f59e0b",
            "HAPPY": "#4ade80",
        }
        col = state_colors.get(self.lobo_state, "#38bdf8")
        self.dash_state_badge.setText(self.lobo_state)
        self.dash_state_badge.setStyleSheet(
            f"font-size: 10px; font-weight: 700; color: {col}; "
            f"background-color: rgba(255, 255, 255, 18); border-radius: 6px; padding: 2px 7px; border: none;"
        )
        self.dash_conn_label.setText("Brain Connected" if self.brain_connected else "Brain Offline")
        self.dash_conn_label.setStyleSheet(
            f"font-size: 10px; color: {'#4ade80' if self.brain_connected else '#94a3b8'}; border: none; background: transparent;"
        )

        snippet = (
            self.lobo_detail
            if self.lobo_state not in ("IDLE", "HAPPY") and self.lobo_detail
            else (self.lobo_last_reply or self.lobo_detail or "Click Ask Max, press Ctrl+Shift+L, or say \"Hey Max\".")
        )
        snippet_str = str(snippet).strip()
        if len(snippet_str) > 130:
            snippet_str = snippet_str[:127] + "..."
        self.dash_reply_label.setText(snippet_str)

        is_2fa = self.lobo_state == "WAITING_2FA"
        show_2fa = bool(self.island_remote_cfg.get("show_2fa_buttons", True))
        self.dash_2fa_card.setVisible(is_2fa and show_2fa)
        if is_2fa:
            action_title = (
                (self.lobo_challenge or {}).get("actionTitle")
                or self.lobo_detail
                or "Approve sensitive action"
            )
            self.dash_2fa_action_label.setText(str(action_title)[:88])

        if hasattr(self, "dash_passkey_card"):
            self.dash_passkey_card.setVisible(self.lobo_state == "WAITING_PASSKEY")

        self._sync_media_widgets()

    def _start_global_hotkey(self):
        self._hotkey_listener = None
        try:
            from pynput import keyboard as pynput_keyboard

            def _on_activate():
                self.voice_hotkey_signal.emit()

            listener = pynput_keyboard.GlobalHotKeys({"<ctrl>+<shift>+l": _on_activate})
            listener.daemon = True
            listener.start()
            self._hotkey_listener = listener
        except Exception as exc:
            print(f"Global hotkey unavailable (Ctrl+Shift+L): {exc}")

    def _cancel_hover_expand(self):
        if hasattr(self, "hover_delay_timer") and self.hover_delay_timer.isActive():
            self.hover_delay_timer.stop()

    def _on_hover_delay_elapsed(self):
        if (
            self.island_remote_cfg.get("hover_to_expand", True)
            and self.current_state == "Idle"
            and not self.is_dialog_open
            and self.lobo_state not in ("WAITING_2FA", "WAITING_PASSKEY")
        ):
            self.change_state("Hover")

    def enterEvent(self, event):
        if (
            self.island_remote_cfg.get("hover_to_expand", True)
            and self.current_state == "Idle"
            and not self.is_dialog_open
            and self.lobo_state not in ("WAITING_2FA", "WAITING_PASSKEY")
            and not self.hover_delay_timer.isActive()
        ):
            self.hover_delay_timer.start(180)
        super().enterEvent(event)

    def leaveEvent(self, event):
        self._cancel_hover_expand()
        super().leaveEvent(event)

    def approve_2fa(self):
        cid = str((self.lobo_challenge or {}).get("challengeId") or "").strip()
        if cid and hasattr(self, "brain_client") and self.brain_client.send_2fa_decision(cid, "APPROVED_RIGHT_TOUCH"):
            self.lobo_detail = "Approved from Dynamic Island"
            self._sync_lobo_dashboard()

    def deny_2fa(self):
        cid = str((self.lobo_challenge or {}).get("challengeId") or "").strip()
        if cid and hasattr(self, "brain_client") and self.brain_client.send_2fa_decision(cid, "DENIED_LEFT_TOUCH"):
            self.lobo_detail = "Denied from Dynamic Island"
            self._sync_lobo_dashboard()

    def submit_passkey(self):
        if not hasattr(self, "dash_passkey_input") or not hasattr(self, "brain_client"):
            return
        val = self.dash_passkey_input.text().strip()
        if not val:
            return
        self.brain_client.send_passkey_submit(val)
        self.dash_passkey_input.clear()

    def cancel_passkey(self):
        if hasattr(self, "dash_passkey_input"):
            self.dash_passkey_input.clear()
        if hasattr(self, "brain_client"):
            self.brain_client.send_passkey_cancel()

    def on_brain_passkey_challenge(self, info):
        msg = str((info or {}).get("prompt") or "Enter passkey to unlock Max Lobo for this session.")
        self.lobo_state = "WAITING_PASSKEY"
        self.lobo_detail = "Passkey Required"
        if hasattr(self, "dash_passkey_msg_label"):
            self.dash_passkey_msg_label.setText(msg)
            self.dash_passkey_msg_label.setStyleSheet("font-size: 11px; color: #e2e8f0; border: none; background: transparent;")
        if hasattr(self, "dash_passkey_input"):
            self.dash_passkey_input.clear()
        self.execute_liquid_transition()
        self.update_feature_view()
        self.raise_()
        self.activateWindow()
        if hasattr(self, "dash_passkey_input"):
            QTimer.singleShot(120, Qt.TimerType.CoarseTimer, self.dash_passkey_input.setFocus)

    def on_brain_passkey_status(self, info):
        err = str((info or {}).get("error") or "Wrong passkey.")
        if hasattr(self, "dash_passkey_msg_label"):
            self.dash_passkey_msg_label.setText(err)
            self.dash_passkey_msg_label.setStyleSheet("font-size: 11px; font-weight: 700; color: #fca5a5; border: none; background: transparent;")
        if hasattr(self, "dash_passkey_input"):
            self.dash_passkey_input.clear()
            self.dash_passkey_input.setFocus()

    def on_brain_passkey_resolved(self, info):
        ok = bool((info or {}).get("ok", False))
        if hasattr(self, "dash_passkey_input"):
            self.dash_passkey_input.clear()
        if self.lobo_state == "WAITING_PASSKEY":
            self.lobo_state = "THINKING" if ok else "IDLE"
            self.lobo_detail = "Unlocked!" if ok else str((info or {}).get("error") or "Locked")
            self.execute_liquid_transition()
        self.update_feature_view()



    def _format_lobo_ticker(self):
        state = self.lobo_state
        detail = (self.lobo_detail or "").strip()
        if state == "LISTENING":
            return detail[:42] if detail else "Listening..."
        if state == "THINKING":
            text = detail or "Thinking..."
            return text[:42] + ("..." if len(text) > 42 else "")
        if state == "TOOL_CALL":
            text = detail or "Running tool..."
            return f"Tool: {text[:36]}" + ("..." if len(text) > 36 else "")
        if state == "SPEAKING":
            text = detail or "Speaking..."
            return text[:42] + ("..." if len(text) > 42 else "")
        if state == "WAITING_2FA":
            return "2FA CONSENT REQUIRED"
        if state == "WAITING_PASSKEY":
            return "PASSKEY REQUIRED"
        if state == "HAPPY":
            return detail[:32] if detail else "Max Happy!"
        return "Max Ready"

    def on_brain_connection_changed(self, connected):
        was_connected = self.brain_connected
        self.brain_connected = bool(connected)
        if not connected and self.lobo_state != "IDLE":
            self.lobo_state = "IDLE"
            self.lobo_challenge = None
            self.lobo_detail = "Brain offline"
            self.execute_liquid_transition()
        elif was_connected != self.brain_connected and self.current_state == "Idle":
            self.execute_liquid_transition()
        if self.brain_connected and hasattr(self, "_latest_weather") and isinstance(self._latest_weather, dict):
            w = self._latest_weather
            self.brain_client.send_weather_update(
                str(w.get("temp") or ""),
                str(w.get("city") or ""),
                str(w.get("desc") or ""),
            )
        self.update_feature_view()

    def on_brain_state_changed(self, state, detail):
        prev = self.lobo_state
        self.lobo_state = (state or "IDLE").upper()
        self.lobo_detail = detail or ""
        if self.lobo_state != "WAITING_2FA":
            self.lobo_challenge = None
        if self.lobo_state != prev:
            self.execute_liquid_transition()
        self.update_feature_view()

    def on_brain_2fa_challenge(self, challenge):
        self.lobo_challenge = challenge if isinstance(challenge, dict) else {}
        self.lobo_state = "WAITING_2FA"
        self.lobo_detail = str(self.lobo_challenge.get("actionTitle") or self.lobo_detail or "System Action")
        self.execute_liquid_transition()
        self.update_feature_view()

    def on_brain_2fa_resolved(self, info):
        self.lobo_challenge = None
        if self.lobo_state == "WAITING_2FA":
            self.lobo_state = "THINKING"
            self.execute_liquid_transition()
        self.update_feature_view()

    def on_brain_reply_received(self, text):
        if text:
            self.lobo_last_reply = str(text).strip()
            self._sync_lobo_dashboard()

    def on_brain_transcript_received(self, text):
        if text:
            self.lobo_last_transcript = str(text).strip()
            if self.island_remote_cfg.get("show_voice_transcript", True):
                self.lobo_detail = self.lobo_last_transcript
                self.update_content()

    def apply_island_config(self, cfg):
        if not isinstance(cfg, dict):
            return
        self.island_remote_cfg.update(cfg)

        enabled = bool(self.island_remote_cfg.get("enabled", True))
        if enabled and self.isHidden():
            self.show()
        elif not enabled and self.isVisible():
            self.hide()

        # Always on top toggle
        flags = Qt.WindowType.FramelessWindowHint | Qt.WindowType.Tool
        if self.island_remote_cfg.get("always_on_top", True):
            flags |= Qt.WindowType.WindowStaysOnTopHint
        if self.windowFlags() != flags:
            was_vis = self.isVisible()
            self.setWindowFlags(flags)
            if was_vis and enabled:
                self.show()

        # Opacity & Accent styling
        opacity = max(0.35, min(1.0, float(self.island_remote_cfg.get("opacity", 0.96))))
        self.setWindowOpacity(opacity)

        accent = str(self.island_remote_cfg.get("accent_color") or self.accent_color).strip()
        if accent.startswith("#") and accent != self.accent_color:
            self.accent_color = accent
            self.setStyleSheet(get_stylesheet(self.accent_color))
            if hasattr(self, "btn_voice"):
                self.btn_voice.setIcon(qta.icon("mdi.microphone", color=self.accent_color))

        # Size preset scaling
        preset = str(self.island_remote_cfg.get("size_preset") or "normal").lower()
        self._size_scale = {"compact": 0.85, "wide": 1.22}.get(preset, 1.0)

        # Mini face & media/2FA visibility
        show_face = bool(self.island_remote_cfg.get("show_mini_face", True))
        if hasattr(self, "lobo_eyes"):
            self.lobo_eyes.setVisible(show_face)

        # Apply click-through state if requested
        if not self.island_remote_cfg.get("click_through_idle", True):
            try:
                hwnd = int(self.winId())
                ex = ctypes.windll.user32.GetWindowLongW(hwnd, -20)
                WS_EX_TRANSPARENT = 0x20
                if ex & WS_EX_TRANSPARENT:
                    ctypes.windll.user32.SetWindowLongW(hwnd, -20, ex & ~WS_EX_TRANSPARENT)
            except Exception:
                pass

        self.recenter_window()
        self.execute_liquid_transition()
        self.update_island_geometry(self.get_island_rect(), self.get_current_radius())
        self.update_content()
        self._sync_lobo_dashboard()
        self.update()

    def on_island_test_received(self, payload):
        title = str((payload or {}).get("title") or "LOBO Island")
        detail = str((payload or {}).get("detail") or "Test Notification / Expanded Preview")
        collapse_ms = int(round(float(self.island_remote_cfg.get("auto_collapse_sec", 3.0)) * 1000))
        self.event_title = title
        self.event_text = detail
        if self.current_state == "Notify":
            self.update_feature_view()
            self.execute_liquid_transition()
        else:
            self.change_state("Notify")
        self.revert_timer.start(max(800, collapse_ms))

    def trigger_lobo_voice(self):
        now = time.monotonic()
        if (now - self._last_voice_trigger_ts) < 0.6:
            return
        if self.lobo_state in ("LISTENING", "THINKING", "TOOL_CALL", "WAITING_2FA", "WAITING_PASSKEY"):
            return
        self._cancel_hover_expand()
        if hasattr(self, "brain_client") and self.brain_client.send_voice_trigger():
            self._last_voice_trigger_ts = now
            if self.lobo_state == "IDLE":
                self.lobo_detail = "Starting mic..."
                self.update_content()
                self._sync_lobo_dashboard()
        else:
            self.show_notification("Max Brain", "Offline", f"Cannot reach {getattr(self.brain_client, 'ws_url', 'BrainBus')}")

    def mousePressEvent(self, event):
        if event.button() == Qt.MouseButton.LeftButton and not self.is_editing_tasks:
            self._cancel_hover_expand()
            child = self.childAt(event.position().toPoint())
            if isinstance(child, QPushButton):
                super().mousePressEvent(event)
                return
            rect = self.get_island_rect()
            if rect.contains(event.position()):
                if self.header_widget.isVisible() or self.current_state == "Idle":
                    self.trigger_lobo_voice()
                    event.accept()
                    return
        super().mousePressEvent(event)

    def _compact_media_label(self):
        full = f"{self.media_title} - {self.media_artist}".strip(" -")
        if len(full) <= 22:
            return full
        padded = full + "   •   "
        start = self._media_marquee_idx % len(padded)
        doubled = padded + padded
        return doubled[start : start + 22]

    def update_content(self):
        self.btn_voice.show()
        show_face = bool(self.island_remote_cfg.get("show_mini_face", True))
        show_media = bool(self.island_remote_cfg.get("show_media_pill", True))
        show_voice = bool(self.island_remote_cfg.get("show_voice_transcript", True))
        if self.lobo_state in ("WAITING_2FA", "WAITING_PASSKEY"):
            self.lobo_eyes.set_state("WAITING_2FA" if self.lobo_state == "WAITING_2FA" else "THINKING")
            self.lobo_eyes.setVisible(show_face)
            self.status_icon.hide()
            self.status_text.setText("2FA CONSENT REQUIRED" if self.lobo_state == "WAITING_2FA" else "PASSKEY REQUIRED")
            self._sync_lobo_dashboard()
            self.update()
            return

        if self.current_state == "Idle":
            if self.lobo_state in ("LISTENING", "THINKING", "TOOL_CALL", "SPEAKING", "HAPPY"):
                self.status_icon.hide()
                self.lobo_eyes.set_state(self.lobo_state)
                self.lobo_eyes.setVisible(show_face)
                self.status_text.setText(self._format_lobo_ticker() if show_voice else f"Max {self.lobo_state}")
                self.update()
                return

            if show_media and self._is_playing_media():
                self.lobo_eyes.set_state("IDLE")
                self.lobo_eyes.setVisible(show_face)
                self.status_icon.setPixmap(qta.icon("mdi.equalizer", color="#22c55e").pixmap(16, 16))
                self.status_icon.show()
                if self.showing_lyrics and self.media_lyric_text:
                    lt = self.media_lyric_text
                    self.status_text.setText(lt[:22] + "..." if len(lt) > 25 else lt)
                else:
                    self._media_marquee_idx += 2
                    self.status_text.setText(self._compact_media_label())
                self.update()
                return

            feature = self.features[self.current_feature_index]
            if show_media and feature == "media" and self.media_state in ("Playing", "Paused"):
                self.lobo_eyes.set_state("IDLE")
                self.lobo_eyes.setVisible(show_face)
                self.status_icon.show()
                if self.showing_lyrics and self.media_lyric_text:
                    self.status_text.setText(self.media_lyric_text)
                else:
                    dt = self.media_title; self.status_text.setText(dt[:20] + "..." if len(dt) > 22 else dt)
                self.status_icon.setPixmap(qta.icon('mdi.music', color='white').pixmap(18, 18))
            elif self.brain_connected:
                self.status_icon.hide()
                self.lobo_eyes.set_state("IDLE")
                self.lobo_eyes.setVisible(show_face)
                now = datetime.datetime.now(); ts = now.strftime("%I:%M %p").lstrip("0")
                self.status_text.setText(f"Max · {ts}")
            else:
                self.lobo_eyes.set_state("IDLE")
                self.lobo_eyes.setVisible(show_face)
                self.status_icon.hide()
                now = datetime.datetime.now(); ts = now.strftime("%I:%M %p").lstrip("0"); self.status_text.setText(f"{now.strftime('%a')}, {ts}")
        self.update()

    def update_perf(self, data):
        cpu, ram, disk = data["cpu"], data["ram"], data["disk"]
        down, up = data["down"], data["up"]
        self.sys_cpu, self.sys_ram, self.sys_disk = int(cpu), int(ram), int(disk)

        self.cpu_label.setText(f"CPU: {self.sys_cpu}%"); self.ram_label.setText(f"RAM: {self.sys_ram}%")
        if hasattr(self, "dash_cpu_badge"):
            self.dash_cpu_badge.setText(f"CPU {self.sys_cpu}%")
            self.dash_ram_badge.setText(f"RAM {self.sys_ram}%")
            self.dash_disk_badge.setText(f"DISK {self.sys_disk}%")

        self.cpu_bar_L[0].setValue(int(cpu)); self.cpu_bar_L[1].setText(f"{int(cpu)}%")
        self.ram_bar_L[0].setValue(int(ram)); self.ram_bar_L[1].setText(f"{int(ram)}%")
        self.disk_bar_L[0].setValue(int(disk)); self.disk_bar_L[1].setText(f"{int(disk)}%")

        def fmt(b):
            if b < 1024: return f"{int(b)} B/s"
            if b < 1024*1024: return f"{int(b/1024)} KB/s"
            return f"{b/(1024*1024):.1f} MB/s"

        self.net_down_L.setText(f"↓ {fmt(down)}"); self.net_up_L.setText(f"↑ {fmt(up)}")

    def update_media(self, state, title, artist, accent_hex):
        was_playing = self._is_playing_media()
        was_active = self._has_active_media()
        self.media_state, self.media_title, self.media_artist = state, title, artist; self.album_accent_color = QColor(accent_hex)
        self.media_playing = state == "Playing"
        if state == "Idle":
            self.showing_lyrics = False
            self.media_lyric_text = ""
            self.media_position = 0.0
            self.media_duration = 0.0
        self.btn_play.setIcon(qta.icon('mdi.pause' if state == "Playing" else 'mdi.play', color='white'))
        self._sync_media_widgets()
        self.update_content()
        if was_playing != self._is_playing_media() or was_active != self._has_active_media():
            self.execute_liquid_transition()
        if self.current_state == "Hover":
            self.update_feature_view()

    def update_media_snapshot(self, snapshot):
        if not isinstance(snapshot, dict):
            return
        was_playing = self._is_playing_media()
        was_active = self._has_active_media()
        title = str(snapshot.get("title") or "")
        artist = str(snapshot.get("artist") or "")
        playing = bool(snapshot.get("playing", False))
        self.media_position = float(snapshot.get("position") or 0.0)
        self.media_duration = float(snapshot.get("duration") or 0.0)
        self.media_playing = playing
        if title:
            self.media_title = title
            self.media_artist = artist
            self.media_state = "Playing" if playing else "Paused"
        elif self.media_state != "Idle" and not playing:
            self.media_title = ""
            self.media_artist = ""
            self.media_state = "Idle"
        self._sync_media_widgets()
        if was_playing != self._is_playing_media() or was_active != self._has_active_media():
            self.execute_liquid_transition()
        self.update_content()

    def update_lyrics(self, text):
        was_showing = self.showing_lyrics
        self.media_lyric_text = text
        self.showing_lyrics = bool(text)
        if was_showing != self.showing_lyrics:
            self.execute_liquid_transition()
        else:
            self.update_content()

    def update_feature_view(self):
        self.btn_voice.show()
        all_panels = (
            self.lobo_dashboard_panel,
            self.media_player_panel,
            self.perf_panel,
            self.weather_panel,
            self.calendar_panel,
            self.month_panel,
            self.basics_panel,
        )
        if self.lobo_state in ("WAITING_2FA", "WAITING_PASSKEY"):
            for p in all_panels:
                p.setVisible(p is self.lobo_dashboard_panel)
            self.perf_widget.hide(); self.media_controls.hide()
            self.header_widget.show()
            self._sync_lobo_dashboard()
            self.update_content()
            return
        if self.current_state == "Idle":
            for p in all_panels:
                p.hide()
            self.perf_widget.hide(); self.media_controls.hide()
            self.header_widget.show(); self.update_content(); return
        if self.current_state == "Notify":
            for p in all_panels:
                p.hide()
            self.perf_widget.hide(); self.media_controls.hide(); self.lobo_eyes.hide(); self.status_icon.show(); self.header_widget.show()
            self.status_icon.setPixmap(qta.icon('mdi.lightning-bolt' if "Lock" in self.event_title else 'mdi.email', color='white').pixmap(18, 18))
            dt = f"{self.event_title} - {self.event_text}"; self.status_text.setText(dt[:45] + "..." if len(dt) > 48 else dt)
            return

        feature = self.features[self.current_feature_index]
        self.header_widget.show()
        self.lobo_dashboard_panel.setVisible(feature == "lobo")
        self.media_player_panel.setVisible(feature == "media")
        self.perf_panel.setVisible(feature == "perf")
        self.weather_panel.setVisible(feature == "weather")
        self.calendar_panel.setVisible(feature == "calendar")
        self.month_panel.setVisible(feature == "month")
        self.basics_panel.setVisible(feature == "basics")
        self.media_controls.hide()
        self.perf_widget.hide()

        if feature == "lobo":
            self.status_icon.hide()
            self.lobo_eyes.set_state(self.lobo_state)
            self.lobo_eyes.show()
            self.status_text.setText("Max Control Center")
            self._sync_lobo_dashboard()
        elif feature == "perf":
            self.lobo_eyes.hide(); self.status_icon.show()
            self.status_text.setText("Performance Status")
            self.status_icon.setPixmap(qta.icon('mdi.speedometer', color='white').pixmap(18, 18))
        elif feature == "media":
            self.lobo_eyes.hide(); self.status_icon.show()
            if self.media_state in ("Playing", "Paused"):
                if self.showing_lyrics and self.media_lyric_text:
                    self.status_text.setText(self.media_lyric_text)
                else:
                    dt = f"{self.media_title} - {self.media_artist}".strip(" -")
                    self.status_text.setText(dt[:30] + "..." if len(dt) > 33 else dt)
            else:
                self.status_text.setText("Music Player")
            self.status_icon.setPixmap(qta.icon('mdi.music', color='white').pixmap(18, 18))
            self._sync_media_widgets()
        else:
            self.lobo_eyes.set_state(self.lobo_state)
            self.lobo_eyes.show()
            self.status_icon.hide()
            self.status_text.setText(feature.capitalize())

    def wheelEvent(self, event):
        if self.current_state == "Hover" and not self.is_editing_tasks:
            delta = event.angleDelta().y()
            self.current_feature_index = (self.current_feature_index + (1 if delta < 0 else -1)) % len(self.features)
            self.execute_liquid_transition()
        super().wheelEvent(event)

    def keyPressEvent(self, event):
                                                                                    
        super().keyPressEvent(event)

    def scroll_controls(self, delta):
        n = len(self.basic_controls_items)
        prev_idx = self.basic_controls_index
        self.basic_controls_index = (self.basic_controls_index + delta) % n
        
                                    
        self.animate_control_balls(True)
        
    def refresh_control_balls(self):
                                                                          
        pass

    def animate_control_balls(self, show):
                                                                    
                                                                                        
        pill_x = (self.width() - self.IDLE_W) // 2
        rect = QRect(pill_x, 20, self.IDLE_W, self.IDLE_H)
        cx = rect.right() - 22                   
        cy = rect.center().y()
        
                                                  
        targets = [
            QPoint(int(cx + 35), int(cy - 60)),                          
            QPoint(int(cx + 42), int(cy - 24)),           
            QPoint(int(cx + 25), int(cy + 22)),                  
            QPoint(int(cx - 18), int(cy + 44)),                                 
            QPoint(int(cx - 58), int(cy + 44))                                  
        ]
        
        n_items = len(self.basic_controls_items)
        
                                                           
                                                                                                         
        indices = [
            (self.basic_controls_index - 2) % n_items,
            (self.basic_controls_index - 1) % n_items,
            self.basic_controls_index,
            (self.basic_controls_index + 1) % n_items,
            (self.basic_controls_index + 2) % n_items
        ]

                                                              
                                                                      
        for i, ball in enumerate(self.control_balls):
            if not show:
                                      
                group = QParallelAnimationGroup(self)
                pos_anim = QPropertyAnimation(ball, b"pos"); pos_anim.setDuration(400); pos_anim.setEasingCurve(QEasingCurve.Type.InQuad)
                                                                          
                pos_anim.setEndValue(QPoint(int(rect.right() - 20), int(rect.bottom() - 20)))
                opa_anim = QPropertyAnimation(ball.graphicsEffect(), b"opacity"); opa_anim.setDuration(400)
                opa_anim.setEndValue(0.0)
                                        
                s_anim = QPropertyAnimation(ball, b"ball_scale"); s_anim.setDuration(400); s_anim.setEndValue(0.7)
                group.addAnimation(pos_anim); group.addAnimation(opa_anim); group.addAnimation(s_anim)
                group.finished.connect(ball.hide); group.start()
                continue

                        
            if show:
                if ball.isHidden() or ball.graphicsEffect().opacity() < 0.1:
                                                                                               
                    ball.move(QPoint(int(rect.right() - 20), int(rect.bottom() - 20)))
                ball.show()
                
            item_idx = (self.basic_controls_index + (i - 1)) % n_items
            item = self.basic_controls_items[item_idx]
            
            ball.setIcon(qta.icon(item["icon"], color='white'))
            ball.action_cmd = item["cmd"]
            
            target = targets[i+1]                                        
            opacity = 1.0 if (i >= 0 and i <= 2) else 0.0
            
                                                     
                                                                      
            scale = 1.15 if i == 1 else 1.0
            
                                                                   
            delay = i * 45 
            ball.animate_to(target, opacity, scale=scale, delay=delay)

    def get_centered_x(self, width):
        sr = self.screen().availableGeometry(); return sr.x() + (sr.width() // 2) - (width // 2)

    def execute_liquid_transition(self):
        if self.is_charging: w, h = 850, 40
        elif self.lobo_state in ("WAITING_2FA", "WAITING_PASSKEY"):
            w, h = self._get_lobo_dashboard_size()
        elif self.current_state == "Idle":
            if self.lobo_state in ("LISTENING", "THINKING", "TOOL_CALL", "SPEAKING"):
                w, h = int(round(self.LOBO_W * self._size_scale)), self.LOBO_H
            elif self.island_remote_cfg.get("show_media_pill", True) and self._is_playing_media():
                w, h = int(round(self.LOBO_MEDIA_COMPACT_W * self._size_scale)), self.IDLE_H
            elif self.features[self.current_feature_index] == "media" and self.showing_lyrics:
                w, h = int(round(self.LYRIC_W * self._size_scale)), self.IDLE_H
            elif self.brain_connected:
                w, h = int(round(self.LOBO_IDLE_W * self._size_scale)), self.IDLE_H
            else:
                w, h = int(round(self.IDLE_W * self._size_scale)), self.IDLE_H
        elif self.current_state == "Notify": w, h = self.NOTIFY_W, self.NOTIFY_H
        else:
            feature = self.features[self.current_feature_index]
            if feature == "lobo": w, h = self._get_lobo_dashboard_size()
            elif feature == "media": w, h = (self.LYRIC_W, self.MUSIC_H + 20) if self.showing_lyrics else (self.MUSIC_W, self.MUSIC_H)
            elif feature == "perf": w, h = self.PERF_W, self.PERF_H + 36
            elif feature == "weather": w, h = self.WEATHER_W, self.WEATHER_H + 36
            elif feature == "calendar":
                w, h = (self.EDIT_W, self.EDIT_H + 36) if self.is_editing_tasks else (self.CALENDAR_W, self.CALENDAR_H + 36)
            elif feature == "month": w, h = self.MONTH_W, self.MONTH_H + 36
            elif feature == "basics": w, h = self.IDLE_W + 40, self.IDLE_H + 36
            else: w, h = self.EXP_W, self.EXP_H
        if not self.is_charging:
             self.shine_anim.stop(); self.shine_anim.setStartValue(0.0); self.shine_anim.setEndValue(1.0); self.shine_anim.start()
        
                                      
        def set_bg_target(anim, current_val, target_val):
            anim.stop(); anim.setStartValue(current_val); anim.setEndValue(target_val); anim.start()

        is_hover = (self.current_state != "Idle" and self.current_state != "Notify" and self.lobo_state not in ("WAITING_2FA", "WAITING_PASSKEY"))
        feat = self.features[self.current_feature_index] if is_hover else None

                                        
        self.animate_control_balls(feat == "basics")
        
        set_bg_target(self.weather_bg_anim, self._weather_bg_opacity, 1.0 if feat == "weather" else 0.0)
        set_bg_target(self.perf_bg_anim, self._perf_bg_opacity, 1.0 if feat == "perf" else 0.0)
        set_bg_target(self.calendar_bg_anim, self._calendar_bg_opacity, 1.0 if feat == "calendar" else 0.0)
        set_bg_target(self.month_bg_anim, self._month_bg_opacity, 1.0 if feat == "month" else 0.0)

        self.anim_group.stop()
        self.content_pos_anim.setStartValue(QPoint(0, 0))
        self.content_pos_anim.setEndValue(QPoint(0, 0))
        self.opacity_anim.setStartValue(1.0); self.opacity_anim.setKeyValueAt(0.3, 0.0); self.opacity_anim.setEndValue(1.0)
        self.island_w_anim.setStartValue(self._island_w); self.island_w_anim.setEndValue(w)
        self.island_h_anim.setStartValue(self._island_h); self.island_h_anim.setEndValue(h)
        QTimer.singleShot(250, Qt.TimerType.CoarseTimer, self.update_feature_view)
        QTimer.singleShot(250, Qt.TimerType.CoarseTimer, lambda: self.reset_content_slide(w))
        self.anim_group.start()

    def reset_content_slide(self, target_w):
        current_y = self.content_container.y()
        self.content_pos_anim.stop()
        self.content_pos_anim.setStartValue(QPoint(target_w // 4, current_y))
        self.content_pos_anim.setEndValue(QPoint(0, current_y))
        self.content_pos_anim.start()

    def change_state(self, new):
        if self.current_state == new: return
        self.current_state = new; self.execute_liquid_transition()

    def set_island_style(self, style):
        self.island_style = style
        self.save_settings()
        self.recenter_window()
        self.execute_liquid_transition()
        self.update_island_geometry(self.get_island_rect(), self.get_current_radius())
        self.update()

    def set_animation_style(self, style):
        self.animation_style = style
        self.save_settings()
        self.update()

    def get_island_rect(self):
        W = min(self._island_w, max(160, self.width() - 32))
        H = self._island_h
        top_margin = 0 if self.island_style == "Notch Nook" else int(self.island_remote_cfg.get("top_margin_px", 10))
        pos = str(self.island_remote_cfg.get("position") or "top-center").lower()
        if pos == "top-left":
            x = 16.0
        elif pos == "top-right":
            x = max(16.0, float(self.width() - W - 16))
        else:
            x = (self.width() - W) / 2.0
        return QRectF(x, float(top_margin), float(W), float(H))

    def recenter_window(self):
        if self.compatibility_mode:
            # Unlock size restrictions to allow full-screen expansion
            self.setMinimumSize(0, 0)
            self.setMaximumSize(16777215, 16777215)
            sr = self.screen().availableGeometry()
            self.setGeometry(sr)
        else:
            self.setFixedSize(1200, 700)
            top_y = 0 if self.island_style == "Notch Nook" else int(self.island_remote_cfg.get("top_margin_px", 10))
            self.move(self.get_centered_x(self.width()), top_y)

    def toggle_compatibility_mode(self):
        self.compatibility_mode = not self.compatibility_mode
        self.save_settings()
        self.recenter_window()
        self.update_island_geometry(self.get_island_rect(), self.get_current_radius())
        self.update()

    def check_mouse_position(self):
        if self.current_state == "Notify" or self.is_dialog_open: return
        cursor_pos = QCursor.pos()
        rect = self.get_island_rect()
        
                                                                                  
        global_top_left = self.mapToGlobal(QPoint(int(rect.x()), int(rect.y())))
        global_bottom_right = self.mapToGlobal(QPoint(int(rect.right()), int(rect.bottom())))
        global_rect = QRect(global_top_left, global_bottom_right)
        
                                                                            
                                                                              
        hit_rect = global_rect.adjusted(-15, -10, 80, 50)  
        hwnd = int(self.winId())
        ex = ctypes.windll.user32.GetWindowLongW(hwnd, -20)
        WS_EX_TRANSPARENT = 0x20
        
        if hit_rect.contains(cursor_pos):
            if ex & WS_EX_TRANSPARENT:
                ctypes.windll.user32.SetWindowLongW(hwnd, -20, ex & ~WS_EX_TRANSPARENT)
            self.revert_timer.stop()
            if (
                self.island_remote_cfg.get("hover_to_expand", True)
                and self.lobo_state not in ("WAITING_2FA", "WAITING_PASSKEY")
                and self.current_state == "Idle"
                and not self.hover_delay_timer.isActive()
            ):
                self.hover_delay_timer.start(180)
        else:
            self._cancel_hover_expand()
            if self.island_remote_cfg.get("click_through_idle", True):
                if not (ex & WS_EX_TRANSPARENT):
                    ctypes.windll.user32.SetWindowLongW(hwnd, -20, ex | WS_EX_TRANSPARENT)
            elif ex & WS_EX_TRANSPARENT:
                ctypes.windll.user32.SetWindowLongW(hwnd, -20, ex & ~WS_EX_TRANSPARENT)
            if self.current_state == "Hover":
                if not self.revert_timer.isActive():
                    collapse_ms = int(round(float(self.island_remote_cfg.get("auto_collapse_sec", 3.0)) * 1000))
                    self.revert_timer.start(max(500, collapse_ms))

    def contextMenuEvent(self, event):
        menu = QMenu(self); menu.setStyleSheet("QMenu { background-color: #1a1a1a; color: #fff; border: 1px solid #333; padding: 4px; border-radius: 6px; } QMenu::item:selected { background-color: " + self.accent_color + "; }")
        am = menu.addMenu("Animation Style")
        for s in ["Glow Sweep", "Fluid Blobs", "Neon Border"]:
            a = am.addAction(s); a.setCheckable(True); a.setChecked(self.animation_style == s); a.triggered.connect(lambda _, st=s: self.set_animation_style(st))
        sm = menu.addMenu("Island Style")
        for s in ["Default", "Liquid Glass", "Notch Nook"]:
            a = sm.addAction(s); a.setCheckable(True); a.setChecked(self.island_style == s); a.triggered.connect(lambda _, st=s: self.set_island_style(st))
        
        menu.addSeparator()
        comp_action = menu.addAction("Fix Big Box (Compatibility Mode)")
        comp_action.setCheckable(True)
        comp_action.setChecked(self.compatibility_mode)
        comp_action.triggered.connect(self.toggle_compatibility_mode)
        
        loc_action = menu.addAction("Change Location")
        loc_action.triggered.connect(self.change_location_dialog)

        menu.addSeparator()
        brain_status = "Connected" if self.brain_connected else "Offline"
        voice_action = menu.addAction(f"Ask Max Voice (Ctrl+Shift+L) [{brain_status}]")
        voice_action.triggered.connect(self.trigger_lobo_voice)

        menu.addSeparator(); qa = menu.addAction("Quit"); qa.triggered.connect(self.close); menu.exec(self.mapToGlobal(event.pos()))

    def closeEvent(self, event):
        self._cancel_hover_expand()
        if getattr(self, "_hotkey_listener", None) is not None:
            try:
                self._hotkey_listener.stop()
            except Exception:
                pass
            self._hotkey_listener = None
        if hasattr(self, "brain_client"):
            self.brain_client.stop()
        self.perf_monitor.stop()
        self.media_monitor.stop()
        self.key_monitor.stop()
        self.notif_monitor.stop()
        self.weather_monitor.stop()
        super().closeEvent(event)

if __name__ == "__main__":
    app = QApplication(sys.argv)
    try:
        from PyQt6.QtGui import QFont

        # Provide Telugu/Devanagari glyph fallback so Qt stops logging missing script 17 warnings
        QFont.insertSubstitutions("Segoe UI Variable Display", ["Nirmala UI", "Segoe UI"])
        QFont.insertSubstitutions("Segoe UI", ["Nirmala UI"])
    except Exception:
        pass
    island = DynamicIsland(); island.show()
    QTimer.singleShot(100, Qt.TimerType.CoarseTimer, lambda: (island.update_island_geometry(island.get_island_rect(), island.get_current_radius()), island.content_container.move(0, 0), island.update()))
    sys.exit(app.exec())
