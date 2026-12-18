# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Structured failures that cannot be repaired by increasing model effort."""
import copy
import json


def refusal_error(exc, **details):
    """Keep the safe provider category through delegation. Only pre-stream errors have an HTTP status."""
    category = exc.category
    details['provider_category'] = category
    if getattr(exc, 'http_status', None) is not None:
        details['http_status'] = exc.http_status
    if category in ('rate_limit', 'service_unavailable', 'provider_refused'):
        scope = 'transport'
    elif category in ('quota', 'auth'):
        scope = 'account'
    else:
        scope = 'context' if category == 'context_overflow' else 'provider'
    return {'code': 'provider_rate_limit' if category == 'rate_limit' else category, 'message': str(exc),
            'scope': scope, 'retryable': scope in ('account', 'transport'), 'details': details}


class WorkerInputError(ValueError):
    def __init__(self, message, *, code='invalid_worker_input', details=None, scope='input'):
        super().__init__(message)
        self.code, self.details, self.scope = code, copy.deepcopy(details or {}), scope
        json.dumps(self.details, allow_nan=False)

    def as_dict(self):
        return {'code': self.code, 'message': str(self), 'retryable': False,
                'scope': self.scope, 'details': copy.deepcopy(self.details)}
