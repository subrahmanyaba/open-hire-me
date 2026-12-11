'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, FileText, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input, Textarea } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { PageHeader } from '@/components/states';
import { useCreateJob } from '@/lib/queries';
import { SAMPLE_JOBS } from '@/lib/sample-jd';
import type { RemotePolicy } from '@/lib/types';

interface FormState {
  title: string;
  client: string;
  rawDescription: string;
  location: string;
  remote: RemotePolicy;
  minYears: string;
}

const EMPTY: FormState = { title: '', client: '', rawDescription: '', location: '', remote: 'HYBRID', minYears: '' };

export default function NewJobPage() {
  const router = useRouter();
  const create = useCreateJob();
  const [form, setForm] = React.useState<FormState>(EMPTY);
  const [errors, setErrors] = React.useState<Partial<Record<keyof FormState, string>>>({});
  const [sampleIdx, setSampleIdx] = React.useState(0);

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined }));
  };

  const loadSample = () => {
    const s = SAMPLE_JOBS[sampleIdx % SAMPLE_JOBS.length];
    setForm({ title: s.title, client: s.client, rawDescription: s.rawDescription, location: s.location, remote: s.remote, minYears: String(s.minYears) });
    setErrors({});
    setSampleIdx((i) => i + 1);
  };

  const validate = (): boolean => {
    const e: Partial<Record<keyof FormState, string>> = {};
    if (!form.title.trim()) e.title = 'Title is required';
    if (!form.client.trim()) e.client = 'Client is required';
    if (form.rawDescription.trim().length < 40) e.rawDescription = 'Paste the full job description (at least 40 characters)';
    if (!form.location.trim()) e.location = 'Location is required';
    if (form.minYears && (!/^\d+(\.\d+)?$/.test(form.minYears) || Number(form.minYears) > 50)) e.minYears = 'Enter a number of years';
    setErrors(e);
    return Object.keys(e).length === 0;
  };

  const onSubmit = (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!validate()) return;
    create.mutate(
      {
        title: form.title.trim(),
        client: form.client.trim(),
        rawDescription: form.rawDescription.trim(),
        constraints: {
          location: form.location.trim(),
          remote: form.remote,
          ...(form.minYears ? { minYears: Number(form.minYears) } : {}),
        },
      },
      { onSuccess: (job) => router.push(job?.id ? `/jobs/${job.id}` : '/jobs') },
    );
  };

  const fieldProps = (k: keyof FormState) => ({
    id: k,
    'aria-invalid': errors[k] ? true : undefined,
    'aria-describedby': errors[k] ? `${k}-error` : undefined,
  });
  const err = (k: keyof FormState) =>
    errors[k] ? (
      <p id={`${k}-error`} className="text-xs text-destructive">
        {errors[k]}
      </p>
    ) : null;

  return (
    <>
      <Button variant="ghost" size="sm" asChild className="mb-2 -ml-2">
        <Link href="/jobs">
          <ArrowLeft /> Jobs
        </Link>
      </Button>
      <PageHeader title="Onboard a new job" description="The OnboardingAgent decomposes the raw JD into boolean queries, target titles, skills and a weighted rubric." />
      <form onSubmit={onSubmit} noValidate className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="flex-row items-start justify-between gap-4 space-y-0">
            <div>
              <CardTitle>Job description</CardTitle>
              <CardDescription>Paste the client&apos;s JD exactly as received.</CardDescription>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={loadSample}>
              <FileText /> Load sample JD
            </Button>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="title">Job title</Label>
                <Input {...fieldProps('title')} value={form.title} onChange={(e) => set('title', e.target.value)} placeholder="Senior Backend Engineer" />
                {err('title')}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="client">Client</Label>
                <Input {...fieldProps('client')} value={form.client} onChange={(e) => set('client', e.target.value)} placeholder="Acme Corp" />
                {err('client')}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rawDescription">Raw job description</Label>
              <Textarea
                {...fieldProps('rawDescription')}
                value={form.rawDescription}
                onChange={(e) => set('rawDescription', e.target.value)}
                rows={16}
                className="font-mono text-xs leading-relaxed"
                placeholder="Paste the full job description here…"
              />
              <div className="flex justify-between">
                {err('rawDescription') ?? <span />}
                <span className="tabular text-xs text-muted-foreground">{form.rawDescription.length} chars</span>
              </div>
            </div>
          </CardContent>
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>Client constraints</CardTitle>
              <CardDescription>Hard filters applied before scoring.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="location">Location</Label>
                <Input {...fieldProps('location')} value={form.location} onChange={(e) => set('location', e.target.value)} placeholder="Berlin, Germany" />
                {err('location')}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="remote">Remote policy</Label>
                <Select value={form.remote} onValueChange={(v) => set('remote', v as RemotePolicy)}>
                  <SelectTrigger id="remote" aria-label="Remote policy">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="REMOTE">Remote</SelectItem>
                    <SelectItem value="HYBRID">Hybrid</SelectItem>
                    <SelectItem value="ONSITE">On-site</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="minYears">Minimum years of experience</Label>
                <Input
                  {...fieldProps('minYears')}
                  inputMode="decimal"
                  value={form.minYears}
                  onChange={(e) => set('minYears', e.target.value)}
                  placeholder="Optional — e.g. 5"
                />
                {err('minYears')}
              </div>
            </CardContent>
          </Card>
          <Button type="submit" size="lg" className="w-full" loading={create.isPending}>
            <Sparkles /> Decompose &amp; onboard job
          </Button>
          <p className="text-center text-xs text-muted-foreground">The job becomes eligible for batch sourcing once decomposition completes.</p>
        </div>
      </form>
    </>
  );
}
