from django.apps import AppConfig


class OperationsConfig(AppConfig):
    name = 'operations'

    def ready(self):
        from . import events  # noqa: F401 - register transactional event producers
