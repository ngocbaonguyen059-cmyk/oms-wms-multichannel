"""Sliding 5-minute API error-rate tracker and alerting middleware (NFR-19)."""
from collections import deque
import logging
from threading import Lock
import time

logger = logging.getLogger('operations')


class ErrorRateTracker:
    def __init__(self, *, window_seconds=300, threshold_percent=1.0, min_requests=10, alert_cooldown_seconds=60):
        self.window_seconds = window_seconds
        self.threshold_percent = threshold_percent
        self.min_requests = min_requests
        self.alert_cooldown_seconds = alert_cooldown_seconds
        self._lock = Lock()
        self._events = deque()
        self._last_alert_at = 0.0

    def _prune(self, current):
        cutoff = current - self.window_seconds
        while self._events and self._events[0][0] < cutoff:
            self._events.popleft()

    def _compute(self):
        total = len(self._events)
        errors = sum(1 for _, is_error in self._events if is_error)
        rate = round((errors / total) * 100.0, 2) if total else 0.0
        alerting = bool(total >= self.min_requests and rate > self.threshold_percent)
        return {
            'windowSeconds': self.window_seconds,
            'totalRequests': total,
            'serverErrors': errors,
            'errorRatePercent': rate,
            'alertThresholdPercent': self.threshold_percent,
            'alerting': alerting,
        }

    def record(self, status_code, *, now=None):
        current = time.monotonic() if now is None else float(now)
        is_error = int(status_code) >= 500
        should_log = False
        with self._lock:
            self._events.append((current, is_error))
            self._prune(current)
            snap = self._compute()
            if snap['alerting'] and (current - self._last_alert_at) >= self.alert_cooldown_seconds:
                self._last_alert_at = current
                should_log = True
        if should_log:
            logger.error(
                'OBSERVABILITY_ALERT: 5m API error rate %.2f%% (%s/%s) exceeded %.2f%% threshold.',
                snap['errorRatePercent'], snap['serverErrors'], snap['totalRequests'], snap['alertThresholdPercent'],
            )
        return snap

    def snapshot(self, *, now=None):
        current = time.monotonic() if now is None else float(now)
        with self._lock:
            self._prune(current)
            return self._compute()

    def reset(self):
        with self._lock:
            self._events.clear()
            self._last_alert_at = 0.0


tracker = ErrorRateTracker()


class ErrorRateMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        watched = request.path.startswith('/api/v1/')
        try:
            response = self.get_response(request)
        except Exception:
            if watched:
                tracker.record(500)
            raise
        if watched:
            tracker.record(response.status_code)
        return response
